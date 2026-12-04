//! Spend caps: the three scopes, the parse rules, the check and the message.
//!
//! Ported from `apps/api/src/services/budgets.ts`. Cost has been recorded on every
//! `requests` row since the beginning, and nothing ever stopped a caller from
//! spending: a runaway agent loop, a retry storm or a misconfigured client could bill
//! without limit, and the only signal was a number on the dashboard afterwards.
//!
//! ## The three scopes, and why all three exist
//!
//! - **Per key** bounds one credential: "this integration may spend $20 a month".
//! - **Per user** bounds a person. Without it, someone with five keys gets five times
//!   the allowance, so key budgets alone cannot express a personal cap.
//! - **Instance** bounds everything, and is the backstop that does not depend on
//!   anyone having configured a key correctly.
//!
//! They are checked **independently and the lowest wins**: a request is refused if it
//! breaches any of them. Nothing is averaged or combined, because "which cap did I
//! hit" has to be answerable.
//!
//! ## Enforcement precision, stated honestly
//!
//! The spend figure is a `SUM(cost)` over the period, cached for a short TTL
//! ([`check::BUDGET_CACHE_TTL_SECS`]). An exact cap would need a counter on the write path
//! maintained in lockstep with the request log, which adds a coordination problem to
//! every request to save a few seconds of overshoot. So the cap is **soft at the
//! edges**: it can overshoot by up to that much traffic and it never undershoots. The
//! TTL is the accuracy ceiling and the UI states it rather than implying the number is
//! exact.
//!
//! ## A limit of `0` is rejected; a malformed value means no budget
//!
//! "Spend nothing" and "unlimited" are both plausible readings of `0`, and a value
//! with two meanings is how a cap silently does nothing — so the write is refused
//! (`400 INVALID_BUDGET`). A **malformed** stored value is the opposite case: refusing
//! every request would turn a JSON typo into an outage, so it means no budget and the
//! budgets page reports the parse failure.

pub mod check;
pub mod message;
pub mod scope;

use chrono::NaiveDateTime;

pub use check::{
    evaluate, is_blocking, BudgetStatus, SpendCache, SpendSource, BUDGET_CACHE_TTL_SECS,
};
pub use message::{budget_message, enforce, usd, usd_pair, Enforcement, WARNING_HEADER};
pub use scope::{parse_budget, period_window, BudgetParse, PeriodWindow};

/// A spend cap.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Budget {
    /// The cap in USD. Strictly greater than zero.
    pub limit_usd: f64,
    /// The period it counts over.
    pub period: BudgetPeriod,
    /// What happens when it is breached.
    pub action: BudgetAction,
}

/// The period a cap counts over.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum BudgetPeriod {
    /// Since local midnight.
    Day,
    /// Since the first of the **calendar** month.
    Month,
    /// Since the beginning of the log.
    Total,
}

impl BudgetPeriod {
    /// The stored spelling.
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Day => "day",
            Self::Month => "month",
            Self::Total => "total",
        }
    }

    /// Parse a stored spelling. Unknown values are `None`, not a guess, and the caller
    /// falls back to `month` — the period a person means when they say "per month".
    pub fn parse(stored: &str) -> Option<Self> {
        match stored {
            "day" => Some(Self::Day),
            "month" => Some(Self::Month),
            "total" => Some(Self::Total),
            _ => None,
        }
    }
}

/// What happens when a cap is breached.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum BudgetAction {
    /// Let the request through, and say so on a response header.
    Warn,
    /// Refuse the request.
    Block,
}

impl BudgetAction {
    /// The stored spelling.
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Warn => "warn",
            Self::Block => "block",
        }
    }

    /// Parse a stored spelling; `None` for anything else, and the caller defaults to
    /// [`BudgetAction::Block`] — a cap that was meant to refuse must not quietly
    /// become advisory.
    pub fn parse(stored: &str) -> Option<Self> {
        match stored {
            "warn" => Some(Self::Warn),
            "block" => Some(Self::Block),
            _ => None,
        }
    }
}

/// Which scope a cap belongs to.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub enum BudgetScope {
    /// One gateway key.
    Key,
    /// One user.
    User,
    /// The whole instance.
    Instance,
}

impl BudgetScope {
    /// The stored spelling, which is also the cache key prefix.
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Key => "key",
            Self::User => "user",
            Self::Instance => "instance",
        }
    }
}

/// The start of the period `budget` counts over, and when it rolls over.
///
/// Convenience over [`period_window`], because every caller that has a budget also
/// wants its window.
pub fn window_of(budget: &Budget, now: NaiveDateTime) -> PeriodWindow {
    period_window(budget.period, now)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The spellings are the stored contract, and an unknown one is refused so the
    /// caller's fallback is visible rather than accidental.
    #[test]
    fn the_stored_spellings_parse_and_an_unknown_one_does_not() {
        assert_eq!(BudgetPeriod::parse("month"), Some(BudgetPeriod::Month));
        assert_eq!(BudgetPeriod::parse("30days"), None);
        assert_eq!(BudgetAction::parse("block"), Some(BudgetAction::Block));
        assert_eq!(BudgetAction::parse("ignore"), None);
        assert_eq!(BudgetScope::Instance.as_str(), "instance");
        assert_eq!(BudgetPeriod::Month.as_str(), "month");
        assert_eq!(BudgetAction::Warn.as_str(), "warn");
    }
}
