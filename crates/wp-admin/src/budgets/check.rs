//! Evaluating one cap against recorded spend, through the documented cache.
//!
//! Ported from `spendSince` / `evaluateBudget` / `isBlocking` in
//! `apps/api/src/services/budgets.ts`.
//!
//! ## The cache is the accuracy ceiling, and it is stated
//!
//! Spend is a `SUM(cost)` over the period, cached for
//! [`BUDGET_CACHE_TTL_SECS`] seconds. A request that finished a moment ago may also not
//! be summed yet, because `requests` rows are written by the log queue. So the cap lags
//! by one flush **plus** the TTL, and both are in the same direction: the cached figure
//! is never higher than the truth, so the cap can **overshoot** by that much traffic and
//! never undershoots. That is the trade the design made, and the UI says so rather than
//! implying the number is exact.
//!
//! An exact cap would need a counter on the write path kept in lockstep with the log,
//! which adds a coordination problem to every request to save a few seconds of
//! overshoot — and puts the same `SUM` on the hot path under exactly the load the cap
//! exists for.
//!
//! ## Keyed per scope and per window
//!
//! The key includes the period start, so a cap that rolls over at midnight re-reads
//! instead of inheriting yesterday's total for up to a TTL. It also includes the scope
//! and id, so a key budget does not force the user and instance totals to be recomputed.

use std::collections::BTreeMap;

use chrono::{Duration, NaiveDateTime};
use futures::future::BoxFuture;

use super::scope::period_window;
use super::{Budget, BudgetAction, BudgetPeriod, BudgetScope};
use crate::Error;

/// How long a spend figure is reused, in seconds.
///
/// This number **is** the cap's accuracy ceiling: the gateway can overshoot a limit by
/// this much traffic. Ten seconds was chosen because it is far below the time it takes a
/// person to notice a runaway loop and far above the per-request cost of the `SUM`.
pub const BUDGET_CACHE_TTL_SECS: i64 = 10;

/// Where recorded spend comes from.
///
/// Injected so a test states the numbers instead of owning a database, and so the TTL
/// behaviour can be asserted by counting calls.
pub trait SpendSource: Send + Sync {
    /// The sum of `cost` for one scope since `start`.
    fn spend(
        &self,
        scope: BudgetScope,
        id: Option<&str>,
        start: NaiveDateTime,
    ) -> BoxFuture<'_, Result<f64, Error>>;
}

/// A spend cache with a TTL.
#[derive(Debug, Clone)]
pub struct SpendCache {
    ttl: Duration,
    entries: BTreeMap<String, (f64, NaiveDateTime)>,
}

impl Default for SpendCache {
    fn default() -> Self {
        Self::documented()
    }
}

impl SpendCache {
    /// A cache with an explicit TTL. A TTL of zero disables caching, which is the
    /// escape hatch for a bug hunt.
    pub fn new(ttl: Duration) -> Self {
        Self {
            ttl,
            entries: BTreeMap::new(),
        }
    }

    /// The cache with the documented ten-second TTL.
    pub fn documented() -> Self {
        Self::new(Duration::seconds(BUDGET_CACHE_TTL_SECS))
    }

    /// How long a figure is reused.
    pub fn ttl(&self) -> Duration {
        self.ttl
    }

    /// Drop every cached figure. Called when a policy edit resets a window, so a
    /// lowered limit cannot inherit an old count.
    pub fn invalidate(&mut self) {
        self.entries.clear();
    }

    /// How many figures are held, expired ones included.
    pub fn len(&self) -> usize {
        self.entries.len()
    }

    /// True when nothing is cached.
    pub fn is_empty(&self) -> bool {
        self.entries.is_empty()
    }

    /// The spend for one scope since `start`, from the cache when it is fresh.
    pub async fn spend(
        &mut self,
        source: &dyn SpendSource,
        scope: BudgetScope,
        id: Option<&str>,
        start: NaiveDateTime,
        now: NaiveDateTime,
    ) -> Result<f64, Error> {
        let key = cache_key(scope, id, start);
        if let Some((spent, at)) = self.entries.get(&key) {
            if self.ttl > Duration::zero() && now - *at < self.ttl {
                return Ok(*spent);
            }
        }
        let spent = source.spend(scope, id, start).await?;
        if self.ttl > Duration::zero() {
            self.entries.insert(key, (spent, now));
        }
        Ok(spent)
    }
}

/// `scope:id:window-start`, so the three scopes and each new period are separate
/// entries.
fn cache_key(scope: BudgetScope, id: Option<&str>, start: NaiveDateTime) -> String {
    format!(
        "{}:{}:{}",
        scope.as_str(),
        id.unwrap_or("-"),
        start.and_utc().timestamp()
    )
}

/// One cap, evaluated against what its scope actually spent.
#[derive(Debug, Clone, PartialEq)]
pub struct BudgetStatus {
    /// Which scope this cap belongs to.
    pub scope: BudgetScope,
    /// The key or user id; `None` for the instance cap.
    pub id: Option<String>,
    /// A human label for the message: a key name, a user's email.
    pub label: Option<String>,
    /// The cap in USD.
    pub limit_usd: f64,
    /// Recorded spend in USD, as of the cache's accuracy.
    pub spent_usd: f64,
    /// `spent / limit`, **not clamped**: over 1 means over budget.
    pub fraction: f64,
    /// The period.
    pub period: BudgetPeriod,
    /// What a breach does.
    pub action: BudgetAction,
    /// When the current period began.
    pub period_start: NaiveDateTime,
    /// When it rolls over; `None` for `total`.
    pub resets_at: Option<NaiveDateTime>,
    /// Whether the cap is reached. `>=`, not `>`: a cap of $20 is spent at $20.
    pub exceeded: bool,
}

impl BudgetStatus {
    /// A budget that refuses traffic, rather than one that only reports.
    pub fn is_blocking(&self) -> bool {
        self.exceeded && self.action == BudgetAction::Block
    }
}

/// Everything one evaluation needs.
///
/// A struct rather than six parameters: three of them are `Option`s of different
/// meanings, and a positional call site is where they get swapped.
pub struct Evaluation<'a> {
    /// Which scope.
    pub scope: BudgetScope,
    /// The key or user id; `None` for the instance cap.
    pub id: Option<&'a str>,
    /// The label the message uses.
    pub label: Option<&'a str>,
    /// The cap.
    pub budget: Budget,
    /// Now, from the injected clock.
    pub now: NaiveDateTime,
}

/// Evaluate one budget against what its scope has actually spent.
pub async fn evaluate(
    spec: &Evaluation<'_>,
    source: &dyn SpendSource,
    cache: &mut SpendCache,
) -> Result<BudgetStatus, Error> {
    let window = period_window(spec.budget.period, spec.now);
    let spent = cache
        .spend(source, spec.scope, spec.id, window.start, spec.now)
        .await?;
    Ok(BudgetStatus {
        scope: spec.scope,
        id: spec.id.map(str::to_owned),
        label: spec.label.map(str::to_owned),
        limit_usd: spec.budget.limit_usd,
        spent_usd: spent,
        // Not clamped: a cap at 340% should read as 340%.
        fraction: if spec.budget.limit_usd > 0.0 {
            spent / spec.budget.limit_usd
        } else {
            0.0
        },
        period: spec.budget.period,
        action: spec.budget.action,
        period_start: window.start,
        resets_at: window.resets_at,
        exceeded: spent >= spec.budget.limit_usd,
    })
}

/// A budget that refuses traffic, rather than one that only reports.
pub fn is_blocking(status: &BudgetStatus) -> bool {
    status.is_blocking()
}

#[cfg(test)]
mod tests;
