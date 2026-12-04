//! What a refused caller sees, and what a warned caller's response carries.
//!
//! Ported from `decimalsFor` / `usdPair` / `budgetMessage` in
//! `apps/api/src/services/budgets.ts`, plus the two response decisions from
//! `requireCaller`.
//!
//! ## `block` is a 429 with NO `Retry-After`
//!
//! Every client in this ecosystem backs off on a 429, and the wait here is **the rest
//! of the period** — a day or a month. A seconds-based header would therefore be a lie,
//! and a client that honoured it would retry into the same refusal. The refusal is
//! rendered as `budget_exceeded`.
//!
//! `warn` does not refuse anything: it lets the request through and adds
//! [`WARNING_HEADER`], because the operator asked to be told, not to be stopped.
//!
//! ## Decimals come from the SMALLER of limit and spend
//!
//! Formatting the two amounts independently produced `$0.000106 of $0.000000`: a
//! working cap whose limit rendered as zero, which reads as "you have no budget at all".
//! One shared scale, chosen from the smaller non-zero figure, keeps both readable — four
//! decimals for ordinary money, more (bounded) when the cap is genuinely tiny.

use super::{BudgetAction, BudgetScope, BudgetStatus};

/// The header a warned response carries.
pub const WARNING_HEADER: &str = "X-Waypoint-Budget-Warning";

/// The machine code a refused response carries.
pub const BLOCK_CODE: &str = "budget_exceeded";

/// The status a refusal answers with.
pub const BLOCK_STATUS: u16 = 429;

/// How many decimals a pair of amounts needs to both read as non-zero.
///
/// Chosen from the **smaller** figure, not from each amount separately. Zero is
/// ignored: a spend of zero is genuinely zero and must not drag the limit's scale up.
pub fn decimals_for(amounts: &[f64]) -> usize {
    let smallest = amounts
        .iter()
        .copied()
        .filter(|value| *value > 0.0 && value.is_finite())
        .fold(f64::INFINITY, f64::min);
    if !smallest.is_finite() {
        return 2;
    }
    if smallest >= 1.0 {
        2
    } else if smallest >= 0.01 {
        4
    } else {
        // Enough decimals to make the small figure visible, bounded so a pathological
        // cap cannot produce a wall of zeros.
        (((-smallest.log10()).ceil() as usize) + 2).clamp(4, 8)
    }
}

/// The pair rendered, in the order a cap reads: `of` this much.
pub struct UsdPair {
    /// The cap.
    pub limit: String,
    /// What has been spent.
    pub spent: String,
}

/// Format a pair of USD amounts on one shared scale.
pub fn usd_pair(limit: f64, spent: f64) -> UsdPair {
    let decimals = decimals_for(&[limit, spent]);
    UsdPair {
        limit: format!("${}", limit.max(0.0).to_finite(decimals)),
        spent: format!("${}", spent.max(0.0).to_finite(decimals)),
    }
}

/// `toFixed`, for a non-finite value: `format!` would print `inf` or `NaN`.
trait Fixed {
    fn to_finite(self, decimals: usize) -> String;
}

impl Fixed for f64 {
    fn to_finite(self, decimals: usize) -> String {
        if self.is_finite() {
            format!("{:.*}", decimals, self)
        } else {
            "0".to_owned()
        }
    }
}

/// Format one amount on its own scale.
pub fn usd(amount: f64) -> String {
    usd_pair(amount, 0.0).limit
}

/// The message a refused caller sees: it names the cap and when it lifts.
pub fn budget_message(status: &BudgetStatus) -> String {
    let where_ = match status.scope {
        BudgetScope::Key => match &status.label {
            Some(label) => format!("this API key ({label})"),
            None => "this API key".to_owned(),
        },
        BudgetScope::User => "your account".to_owned(),
        BudgetScope::Instance => "this gateway".to_owned(),
    };
    let reset = match status.resets_at {
        Some(resets_at) => format!(
            " It resets on {} (server time).",
            resets_at.format("%Y-%m-%d")
        ),
        None => " It has no reset; an operator must raise it.".to_owned(),
    };
    let money = usd_pair(status.limit_usd, status.spent_usd);
    format!(
        "Spend limit reached for {where_}: {} of {} used for this {}.{reset}",
        money.spent,
        money.limit,
        status.period.as_str()
    )
}

/// What the caller's request path should do with a set of evaluated caps.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Enforcement {
    /// No cap is breached.
    Pass,
    /// A `warn` cap is breached: let the request through, with a header.
    Warn {
        /// The header name and value.
        header: (String, String),
        /// The same sentence a refusal would have used.
        message: String,
    },
    /// A `block` cap is breached: refuse, and do not promise when it lifts.
    Block {
        /// Always 429.
        http_status: u16,
        /// Always `budget_exceeded`.
        code: &'static str,
        /// The sentence the caller sees.
        message: String,
        /// Always `None`: the wait is the rest of the period, so a seconds header
        /// would be a lie.
        retry_after: Option<u64>,
    },
}

/// Decide what to do with every scope's verdict.
///
/// The scopes are independent and the **lowest wins**: a request is refused if it
/// breaches any blocking cap, and the message names the tightest one, so "which cap did
/// I hit" has an answer.
pub fn enforce(statuses: &[BudgetStatus]) -> Enforcement {
    let tightest = |blocking: bool| {
        statuses
            .iter()
            .filter(|status| status.exceeded && (status.action == BudgetAction::Block) == blocking)
            .max_by(|a, b| {
                a.fraction
                    .partial_cmp(&b.fraction)
                    .unwrap_or(std::cmp::Ordering::Equal)
            })
    };

    if let Some(status) = tightest(true) {
        return Enforcement::Block {
            http_status: BLOCK_STATUS,
            code: BLOCK_CODE,
            message: budget_message(status),
            // Deliberately empty. See the module doc.
            retry_after: None,
        };
    }
    if let Some(status) = tightest(false) {
        let money = usd_pair(status.limit_usd, status.spent_usd);
        return Enforcement::Warn {
            header: (
                WARNING_HEADER.to_owned(),
                format!(
                    "{} of {} used for this {}",
                    money.spent,
                    money.limit,
                    status.period.as_str()
                ),
            ),
            message: budget_message(status),
        };
    }
    Enforcement::Pass
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::budgets::BudgetPeriod;
    use chrono::NaiveDate;

    fn at(day: u32) -> chrono::NaiveDateTime {
        NaiveDate::from_ymd_opt(2026, 3, day)
            .expect("a real date")
            .and_hms_opt(0, 0, 0)
            .expect("a real time")
    }

    fn status(limit: f64, spent: f64, action: BudgetAction, scope: BudgetScope) -> BudgetStatus {
        BudgetStatus {
            scope,
            id: Some("k1".to_owned()),
            label: Some("build agent".to_owned()),
            limit_usd: limit,
            spent_usd: spent,
            fraction: if limit > 0.0 { spent / limit } else { 0.0 },
            period: BudgetPeriod::Month,
            action,
            period_start: at(1),
            resets_at: Some(at(1) + chrono::Duration::days(31)),
            exceeded: spent >= limit,
        }
    }

    /// **The invariant.** `block` is a 429 with **no** `Retry-After`: every client here
    /// backs off on 429 and the wait is the rest of the period, so a seconds-based
    /// header would be a lie. `warn` refuses nothing and carries the warning header
    /// instead.
    #[test]
    fn block_is_429_without_retry_after_and_warn_is_a_header() {
        let blocked = enforce(&[status(20.0, 25.0, BudgetAction::Block, BudgetScope::Key)]);
        match blocked {
            Enforcement::Block {
                http_status,
                code,
                retry_after,
                message,
            } => {
                assert_eq!(http_status, 429);
                assert_eq!(code, "budget_exceeded");
                assert_eq!(retry_after, None, "the wait is the rest of the period");
                assert!(message.contains("this API key (build agent)"), "{message}");
                assert!(message.contains("It resets on 2026-04-01"), "{message}");
            }
            other => panic!("expected a block, got {other:?}"),
        }

        let warned = enforce(&[status(20.0, 25.0, BudgetAction::Warn, BudgetScope::User)]);
        match warned {
            Enforcement::Warn { header, message } => {
                assert_eq!(header.0, "X-Waypoint-Budget-Warning");
                assert_eq!(header.1, "$25.00 of $20.00 used for this month");
                assert!(message.contains("your account"));
            }
            other => panic!("expected a warning, got {other:?}"),
        }

        // Nothing breached: nothing to say.
        assert_eq!(
            enforce(&[status(20.0, 1.0, BudgetAction::Block, BudgetScope::Key)]),
            Enforcement::Pass
        );
        assert_eq!(enforce(&[]), Enforcement::Pass);
    }

    /// The scopes are independent and the **lowest wins**: a blocking cap decides even
    /// when another scope is only warning, and the message names the tightest breach.
    #[test]
    fn the_tightest_breach_wins_across_scopes() {
        let statuses = [
            status(100.0, 200.0, BudgetAction::Warn, BudgetScope::User),
            status(10.0, 15.0, BudgetAction::Block, BudgetScope::Key),
            status(1000.0, 1100.0, BudgetAction::Block, BudgetScope::Instance),
        ];
        match enforce(&statuses) {
            Enforcement::Block { message, .. } => {
                assert!(message.contains("this API key"), "the tightest cap names itself: {message}");
            }
            other => panic!("expected a block, got {other:?}"),
        }
    }

    /// **The invariant.** Cap-message decimals come from the SMALLER of limit and
    /// spend. Formatting them independently produced `$0.000106 of $0.000000` — a
    /// working cap rendered as zero, so the caller reads "you have no budget".
    #[test]
    fn cap_message_decimals_come_from_the_smaller_amount() {
        // The historical failure: a tiny cap and a slightly larger spend.
        let pair = usd_pair(0.000_000_4, 0.000_106);
        assert_ne!(pair.limit, "$0.000000", "the cap must never read as zero");
        assert_eq!(pair.limit, "$0.00000040");
        assert_eq!(pair.spent, "$0.00010600");
        // Both amounts share one scale, so the two sides are comparable.
        let decimals = |text: &str| text.split('.').nth(1).map_or(0, str::len);
        assert_eq!(decimals(&pair.limit), decimals(&pair.spent));

        // Two decimals is right for ordinary money, and the pair is not distorted by a
        // zero spend on one side.
        let ordinary = usd_pair(20.0, 3.5);
        assert_eq!((ordinary.limit.as_str(), ordinary.spent.as_str()), ("$20.00", "$3.50"));
        assert_eq!(usd(0.25), "$0.2500");
        assert_eq!(usd_pair(20.0, 0.0).spent, "$0.00");
        assert_eq!(decimals_for(&[0.0, 0.0]), 2);

        // And the sentence the caller actually reads keeps both figures legible.
        let tiny = status(0.000_000_4, 0.000_106, BudgetAction::Block, BudgetScope::Instance);
        let message = budget_message(&tiny);
        assert!(message.contains("$0.00010600 of $0.00000040"), "{message}");
        assert!(message.contains("this gateway"));
    }

    /// A `total` cap has no reset, and the message says so rather than promising one.
    #[test]
    fn a_total_cap_says_it_has_no_reset() {
        let mut total = status(5.0, 6.0, BudgetAction::Block, BudgetScope::Key);
        total.period = BudgetPeriod::Total;
        total.resets_at = None;
        total.label = None;
        let message = budget_message(&total);
        assert!(message.contains("this API key:"), "{message}");
        assert!(message.contains("It has no reset; an operator must raise it."), "{message}");
        assert!(message.contains("for this total"));
    }
}
