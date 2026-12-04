//! Parsing a stored budget, and the period it counts over.
//!
//! Ported from `parseBudget` / `periodWindow` in `apps/api/src/services/budgets.ts`.
//!
//! ## Three distinct behaviours, and none of them is a clamp
//!
//! | stored | result | why |
//! |---|---|---|
//! | a positive limit | [`BudgetParse::Budget`] | the cap is in force |
//! | `limitUsd: 0` (or negative) | [`BudgetParse::Rejected`] | two plausible readings, so the write is refused |
//! | absent, `null`, unparseable, not an object | [`BudgetParse::None`] | no cap, and a typo must not become an outage |
//!
//! The rejection is the one worth restating: "spend nothing" and "unlimited" are both
//! defensible meanings of `0`, a value with two meanings is how a cap silently does
//! nothing, and the operator has no way to tell which one the gateway chose. Refusing
//! is the only honest answer, and the route maps it to `400 INVALID_BUDGET`.
//!
//! ## A month is the CALENDAR month
//!
//! Not "30 days": a monthly budget that resets on the 14th is not what anyone means by
//! "per month", and the day of the reset would depend on when the cap was created. The
//! window comes from the injected [`crate::Clock`]'s wall clock, so two replicas in one
//! timezone agree and a test can name the date.

use chrono::{Datelike, Duration, NaiveDateTime};
use serde_json::Value;

use super::{Budget, BudgetAction, BudgetPeriod};
use crate::Error;

/// The result of reading a stored cap.
#[derive(Debug, Clone, Copy, PartialEq)]
pub enum BudgetParse {
    /// No cap. Absent, null, or malformed — a typo is no budget, never an outage.
    None,
    /// A usable cap.
    Budget(Budget),
    /// A cap that cannot be stored, because its value has two plausible readings.
    Rejected {
        /// Why it was refused, phrased for a person.
        why: &'static str,
    },
}

impl BudgetParse {
    /// The cap as a storage decision.
    ///
    /// `Ok(None)` is "no budget"; `Err` is "refuse the write". The two are different
    /// outcomes of the same input, which is why the parse type has three variants
    /// instead of an `Option<Result<…>>`.
    pub fn into_result(self) -> Result<Option<Budget>, Error> {
        match self {
            Self::None => Ok(None),
            Self::Budget(budget) => Ok(Some(budget)),
            Self::Rejected { why } => Err(Error::InvalidBudget { why }),
        }
    }
}

/// Parse a stored budget.
///
/// The value arrives as a JSON column but a row written through raw SQL can arrive as
/// text, so a string is parsed once as JSON before giving up.
pub fn parse_budget(stored: &Value) -> BudgetParse {
    let value: Value = match stored {
        Value::Null => return BudgetParse::None,
        Value::String(text) => match serde_json::from_str(text) {
            Ok(parsed) => parsed,
            Err(_) => return BudgetParse::None,
        },
        other => other.clone(),
    };
    let Some(row) = value.as_object() else {
        return BudgetParse::None;
    };

    let limit = match row.get("limitUsd") {
        None | Some(Value::Null) => return BudgetParse::None,
        Some(Value::Number(number)) => number.as_f64(),
        // A numeric string is what a form posts; anything else is malformed.
        Some(Value::String(text)) => text.trim().parse::<f64>().ok(),
        Some(_) => None,
    };
    let Some(limit) = limit.filter(|value| value.is_finite()) else {
        return BudgetParse::None;
    };
    if limit == 0.0 {
        return BudgetParse::Rejected {
            why: "a limit of 0 means both \"spend nothing\" and \"unlimited\"; set a positive amount, or clear the budget to remove it",
        };
    }
    if limit < 0.0 {
        return BudgetParse::Rejected {
            why: "a negative limit is not a cap; set a positive amount, or clear the budget to remove it",
        };
    }

    let period = row
        .get("period")
        .and_then(Value::as_str)
        .and_then(BudgetPeriod::parse)
        .unwrap_or(BudgetPeriod::Month);
    let action = row
        .get("action")
        .and_then(Value::as_str)
        .and_then(BudgetAction::parse)
        // A cap with an unreadable action blocks: it was stored as a cap, and turning
        // one into an advisory is the failure mode this whole module exists to stop.
        .unwrap_or(BudgetAction::Block);

    BudgetParse::Budget(Budget {
        limit_usd: limit,
        period,
        action,
    })
}

/// The current period's boundaries.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct PeriodWindow {
    /// Inclusive start, on the server's wall clock.
    pub start: NaiveDateTime,
    /// Exclusive end, or `None` for a `total` cap, which never resets.
    pub resets_at: Option<NaiveDateTime>,
}

/// The start of the current period, and when it rolls over.
pub fn period_window(period: BudgetPeriod, now: NaiveDateTime) -> PeriodWindow {
    match period {
        BudgetPeriod::Total => PeriodWindow {
            start: epoch(),
            resets_at: None,
        },
        BudgetPeriod::Day => {
            let start = midnight(now);
            PeriodWindow {
                start,
                resets_at: Some(start + Duration::days(1)),
            }
        }
        BudgetPeriod::Month => {
            let start = first_of_month(now.date().year(), now.date().month());
            let (year, month) = next_month(now.date().year(), now.date().month());
            PeriodWindow {
                start,
                resets_at: Some(first_of_month(year, month)),
            }
        }
    }
}

/// Midnight at the start of `now`'s day.
fn midnight(now: NaiveDateTime) -> NaiveDateTime {
    now.date()
        .and_hms_opt(0, 0, 0)
        .expect("midnight is a real time")
}

/// Midnight on the first of a month.
fn first_of_month(year: i32, month: u32) -> NaiveDateTime {
    chrono::NaiveDate::from_ymd_opt(year, month, 1)
        .expect("the first of a valid month exists")
        .and_hms_opt(0, 0, 0)
        .expect("midnight is a real time")
}

/// The month after `(year, month)`, rolling the year over in December.
fn next_month(year: i32, month: u32) -> (i32, u32) {
    if month == 12 {
        (year + 1, 1)
    } else {
        (year, month + 1)
    }
}

/// The instant a `total` cap starts from: the beginning of the log.
fn epoch() -> NaiveDateTime {
    chrono::NaiveDate::from_ymd_opt(1970, 1, 1)
        .expect("a real date")
        .and_hms_opt(0, 0, 0)
        .expect("midnight is a real time")
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn at(year: i32, month: u32, day: u32, hour: u32) -> NaiveDateTime {
        chrono::NaiveDate::from_ymd_opt(year, month, day)
            .expect("a real date")
            .and_hms_opt(hour, 0, 0)
            .expect("a real time")
    }

    /// **The invariant.** A limit of `0` is rejected rather than read as either
    /// meaning, and a malformed value is **no budget** rather than a refusal of every
    /// request. Three distinct behaviours from one parser.
    #[test]
    fn a_limit_of_zero_is_rejected_a_malformed_value_is_no_budget() {
        let rejected = parse_budget(&json!({"limitUsd": 0, "period": "month"}));
        match rejected {
            BudgetParse::Rejected { why } => assert!(why.contains("both"), "{why}"),
            other => panic!("a 0 limit must be rejected, got {other:?}"),
        }
        let err = rejected.into_result().expect_err("rejected");
        assert_eq!(err.code(), "INVALID_BUDGET");
        assert_eq!(err.status(), 400);
        assert!(parse_budget(&json!({"limitUsd": -5})).into_result().is_err());

        // Malformed: an operator's JSON typo must not become an outage.
        for broken in [
            json!(null),
            json!("{not json"),
            json!([1, 2, 3]),
            json!({"limitUsd": "not-a-number"}),
            json!({"period": "month"}),
            json!({"limitUsd": null}),
        ] {
            assert_eq!(parse_budget(&broken), BudgetParse::None, "{broken}");
            assert_eq!(parse_budget(&broken).into_result(), Ok(None));
        }

        // And a real cap comes back whole, with defaults for the two optional fields.
        let good = parse_budget(&json!({"limitUsd": 20}));
        assert_eq!(
            good,
            BudgetParse::Budget(Budget {
                limit_usd: 20.0,
                period: BudgetPeriod::Month,
                action: BudgetAction::Block,
            })
        );
        assert_eq!(
            parse_budget(&json!({"limitUsd": "12.5", "period": "day", "action": "warn"})),
            BudgetParse::Budget(Budget {
                limit_usd: 12.5,
                period: BudgetPeriod::Day,
                action: BudgetAction::Warn,
            })
        );
        // A value written as text through raw SQL still parses.
        assert_eq!(
            parse_budget(&json!("{\"limitUsd\": 5}")),
            BudgetParse::Budget(Budget {
                limit_usd: 5.0,
                period: BudgetPeriod::Month,
                action: BudgetAction::Block,
            })
        );
    }

    /// **The invariant.** A month is the **calendar** month: it starts on the first and
    /// resets on the first of the next one, whatever day the cap was created on.
    #[test]
    fn a_month_is_the_calendar_month() {
        let window = period_window(BudgetPeriod::Month, at(2026, 3, 15, 14));
        assert_eq!(window.start, at(2026, 3, 1, 0));
        assert_eq!(window.resets_at, Some(at(2026, 4, 1, 0)));

        // December rolls into the next year rather than into month 13.
        let december = period_window(BudgetPeriod::Month, at(2026, 12, 31, 23));
        assert_eq!(december.start, at(2026, 12, 1, 0));
        assert_eq!(december.resets_at, Some(at(2027, 1, 1, 0)));

        // January, so the wrap is not only tested at the end of a year.
        let january = period_window(BudgetPeriod::Month, at(2027, 1, 2, 0));
        assert_eq!(january.start, at(2027, 1, 1, 0));
        assert_eq!(january.resets_at, Some(at(2027, 2, 1, 0)));
    }

    /// A day starts at local midnight and a total never resets.
    #[test]
    fn a_day_window_starts_at_midnight_and_a_total_never_resets() {
        let day = period_window(BudgetPeriod::Day, at(2026, 3, 15, 23));
        assert_eq!(day.start, at(2026, 3, 15, 0));
        assert_eq!(day.resets_at, Some(at(2026, 3, 16, 0)));

        let total = period_window(BudgetPeriod::Total, at(2026, 3, 15, 23));
        assert_eq!(total.start, epoch());
        assert_eq!(total.resets_at, None, "a total cap has no reset to promise");
    }
}
