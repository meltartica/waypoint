//! Account health: which failures bench an account, and for how long.
//!
//! Ported from `apps/api/src/services/account-health.ts`.
//!
//! Measured on the live gateway before this existed: `opencode_zen` answered
//! "Insufficient account funds" **201 times in five hours** — roughly one wasted
//! upstream round trip for every two successful requests. Nothing was wrong with
//! routing; the pool simply never learned that one of its accounts could not serve
//! anything, so the account had to be discovered dead again on every call.
//!
//! ## Three rules, in order of how easy they are to get wrong
//!
//! 1. **Only deterministic failures bench.** A 401/402/403/404 means the same request
//!    would fail the same way, so the attempt can only buy latency. 429 and 5xx are
//!    **transient** and must not bench an account: doing so would remove a healthy
//!    account from the pool exactly when the whole pool is under pressure.
//! 2. **Never bench the last usable account.** If every account is benched the pool is
//!    emptied and a request that might have succeeded after a recovered balance fails
//!    instantly. [`BenchTable::partition`] therefore hands back the full pool when
//!    filtering would empty it — the same fallback `capableAccounts` makes when no
//!    account claims a model.
//! 3. **It is a FILTER, never an ordering.** `orderAccounts` rotates under round-robin,
//!    so hiding an account by moving it down the list silently stops working on most
//!    calls. Filtering is rotation-invariant.
//!
//! ## State is in-process and a bench is a TTL
//!
//! There is no "clear": an operator who fixed a credential waits out the window (two
//! minutes by default) or restarts the process. That is why nothing here has to undo a
//! peer's message, and why [`BenchTable::apply_remote`] can only ever **extend** a
//! local bench — shortening one would bring a dead account back early.

use std::collections::BTreeMap;

use chrono::{Duration, NaiveDateTime};

/// A deterministic reason to bench an account.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub enum BenchReason {
    /// The provider answered with a status that will not change on retry.
    Http(u16),
    /// The plan has no funds, credits or quota left, described in prose.
    NoFunds,
}

impl BenchReason {
    /// How the reason is rendered in a log line and a webhook payload.
    pub fn describe(&self) -> String {
        match self {
            Self::Http(status) => format!("HTTP {status}"),
            Self::NoFunds => "no funds".to_owned(),
        }
    }
}

/// Statuses worth skipping without trying.
///
/// 401 the credential is rejected (needs a human), 402 payment required, 403 the plan
/// does not cover this, 404 the model is not on this account.
pub const DETERMINISTIC_STATUSES: [u16; 4] = [401, 402, 403, 404];

/// Whether `status` is deterministic rather than transient.
pub fn is_deterministic(status: u16) -> bool {
    DETERMINISTIC_STATUSES.contains(&status)
}

/// The reason to bench an account, or `None` when the failure is transient.
///
/// `status` is the **upstream** status, never the status this gateway returned to its
/// caller: a gateway 429 is a rate limit, not a dead credential.
pub fn bench_reason(status: Option<u16>, message: &str) -> Option<BenchReason> {
    if let Some(status) = status {
        if is_deterministic(status) {
            return Some(BenchReason::Http(status));
        }
    }
    funds_message(message).then_some(BenchReason::NoFunds)
}

/// Some providers describe a dead balance in prose, with no useful status.
///
/// The matcher is deliberately the same set of phrases the TypeScript used: a loose
/// "quota" match would bench a healthy account on a rate-limit message, which is
/// rule 1's failure mode.
fn funds_message(message: &str) -> bool {
    let lowered = message.to_ascii_lowercase();
    lowered.contains("quota exceeded")
        || lowered.contains("no credit")
        || [
            "insufficient funds",
            "insufficient account funds",
            "insufficient balance",
            "insufficient account balance",
            "insufficient credits",
            "insufficient account credits",
        ]
        .iter()
        .any(|phrase| lowered.contains(phrase))
}

/// Anything that carries an account id, so the pool can be filtered generically.
pub trait Identified {
    /// The account's row id.
    fn account_id(&self) -> &str;
}

impl Identified for wp_types::Account {
    fn account_id(&self) -> &str {
        self.id.as_str()
    }
}

/// One active bench.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct Bench {
    until: NaiveDateTime,
    reason: BenchReason,
}

/// The bench table.
///
/// Keyed by account id, which is instance-wide: an account is shared infrastructure, so
/// its health is not one caller's business.
#[derive(Debug, Clone, Default)]
pub struct BenchTable {
    entries: BTreeMap<String, Bench>,
}

/// The outcome of filtering a pool.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Partition<'a, T> {
    /// Accounts worth trying. Never empty when the input was not.
    pub usable: Vec<&'a T>,
    /// Accounts currently benched, for the "skipped" count in a usage row.
    pub skipped: Vec<&'a T>,
}

impl BenchTable {
    /// An empty table.
    pub fn new() -> Self {
        Self::default()
    }

    /// Bench `account_id` for `ttl`, and report whether this is **new** information.
    ///
    /// The return value exists so a burst of identical failures logs one line instead of
    /// filling the log with the same sentence and hiding everything else: a bench is
    /// only worth reporting when the account was not already benched for this reason.
    pub fn bench(
        &mut self,
        account_id: &str,
        reason: BenchReason,
        ttl: Duration,
        now: NaiveDateTime,
    ) -> bool {
        let fresh = match self.entries.get(account_id) {
            Some(existing) => existing.reason != reason || existing.until <= now,
            None => true,
        };
        self.entries.insert(
            account_id.to_owned(),
            Bench {
                until: now + ttl,
                reason,
            },
        );
        fresh
    }

    /// Whether the account is currently benched. Expired entries are purged here, so
    /// the table cannot grow without bound.
    pub fn is_benched(&mut self, account_id: &str, now: NaiveDateTime) -> bool {
        match self.entries.get(account_id) {
            None => false,
            Some(bench) if bench.until <= now => {
                self.entries.remove(account_id);
                false
            }
            Some(_) => true,
        }
    }

    /// Why the account is benched, when it is.
    pub fn reason(&mut self, account_id: &str, now: NaiveDateTime) -> Option<BenchReason> {
        self.is_benched(account_id, now);
        self.entries.get(account_id).map(|bench| bench.reason)
    }

    /// Apply a bench published by another replica.
    ///
    /// Deliberately not routed through [`BenchTable::bench`]: that would log a second
    /// time (the bench is the peer's finding, not a fresh failure) and re-publish it, so
    /// two replicas would echo a bench back and forth.
    ///
    /// Returns whether the local state changed. An expiry in the past is ignored, and a
    /// **longer** local bench is kept: taking the earlier expiry would bring a dead
    /// account back early.
    pub fn apply_remote(
        &mut self,
        account_id: &str,
        until: NaiveDateTime,
        reason: BenchReason,
        now: NaiveDateTime,
    ) -> bool {
        if until <= now {
            return false;
        }
        if let Some(existing) = self.entries.get(account_id) {
            if existing.until >= until {
                return false;
            }
        }
        self.entries.insert(account_id.to_owned(), Bench { until, reason });
        true
    }

    /// How many entries the table holds, expired ones included.
    pub fn len(&self) -> usize {
        self.entries.len()
    }

    /// True when no entry exists at all.
    pub fn is_empty(&self) -> bool {
        self.entries.is_empty()
    }

    /// Split the pool into accounts worth trying and accounts currently benched.
    ///
    /// `usable` is never empty when `accounts` is not: a fully benched pool degrades to
    /// the previous behaviour (try anyway) rather than failing instantly. That is rule 2,
    /// and it is the whole reason this returns a struct instead of a filtered `Vec`.
    pub fn partition<'a, T: Identified>(
        &mut self,
        accounts: &'a [T],
        now: NaiveDateTime,
    ) -> Partition<'a, T> {
        let mut usable = Vec::new();
        let mut skipped = Vec::new();
        for account in accounts {
            if self.is_benched(account.account_id(), now) {
                skipped.push(account);
            } else {
                usable.push(account);
            }
        }
        if usable.is_empty() {
            return Partition {
                usable: accounts.iter().collect(),
                skipped: Vec::new(),
            };
        }
        Partition { usable, skipped }
    }
}

#[cfg(test)]
mod tests;
