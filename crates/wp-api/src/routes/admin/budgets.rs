//! `/budgets` — the caller's own caps, and what has been spent against them.
//!
//! Ported from `apps/api/src/routes/budgets.ts` (the personal half; the instance cap is
//! `/system/budget`). The spend figures come from the same seam the request path uses, so a
//! page cannot disagree with the thing that refuses traffic.
//!
//! ## Three rules this file must not re-derive
//!
//! 1. **A limit of `0` is rejected** (400 `INVALID_BUDGET`). "Spend nothing" and "unlimited"
//!    are both plausible, and a value with two meanings is how a cap silently does nothing.
//! 2. **A malformed value means no budget.** Refusing every request because of a JSON typo
//!    turns a typo into an outage.
//! 3. **`block` is 429 with NO `Retry-After`.** Every client in this ecosystem backs off on a
//!    429 and the wait is the rest of the period, so a seconds header would be a lie.
//!
//! All three are asserted in `the_three_budget_rules_hold`, which is also the whole reason
//! `parse_budget` returns three outcomes rather than an `Option`.

use std::sync::Arc;

use axum::extract::State;
use axum::routing::{get, put};
use axum::{Json, Router};
use chrono::NaiveDateTime;
use serde_json::{json, Value};
use wp_admin::budgets::message::{budget_message, Enforcement};
use wp_admin::budgets::scope::{parse_budget, period_window, BudgetParse};
use wp_admin::budgets::{BudgetScope, BudgetStatus};
use wp_db::models::user::UserRow;

use crate::error::ApiError;
use crate::routes::admin::gate::UsageView;
use crate::routes::admin::respond::{ok, require_object, Reply};
use crate::state::AppState;

/// The stored period's spelling, which is the wire spelling.
///
/// `wp_db::models::BudgetPeriod` has no `as_str` and this crate may not add one, so the
/// projection lives here — matched **exhaustively**, so a new variant is a compile error
/// rather than a JSON value that silently reads as "month".
pub(crate) fn period_name(period: wp_db::models::BudgetPeriod) -> &'static str {
    match period {
        wp_db::models::BudgetPeriod::Day => "day",
        wp_db::models::BudgetPeriod::Month => "month",
        wp_db::models::BudgetPeriod::Total => "total",
    }
}

/// What reaching the cap does, in the spelling the wire uses.
pub(crate) fn action_name(action: wp_db::models::BudgetAction) -> &'static str {
    match action {
        wp_db::models::BudgetAction::Warn => "warn",
        wp_db::models::BudgetAction::Block => "block",
    }
}


/// `/budgets`.
pub(crate) fn routes() -> Router<Arc<AppState>> {
    Router::new()
        .route("/budgets", get(list))
        .route("/budgets/me", put(set_own))
}

const SELECT_USER: &str = "SELECT * FROM users WHERE id = $1";
const SET_BUDGET: &str = "UPDATE users SET budget = $2::jsonb WHERE id = $1";
const CLEAR_BUDGET: &str = "UPDATE users SET budget = NULL WHERE id = $1";
const SET_LIMITS: &str = "UPDATE users SET rate_limits = $2::jsonb WHERE id = $1";

/// A refusal shaped as the request path shapes one: 429, the code, and **no** `Retry-After`.
///
/// Kept here so the generation surfaces and this page cannot disagree about what a blocking
/// cap answers; `retry_after` is `None` by construction in `wp-admin` (rule 3).
#[allow(dead_code)]
pub(crate) fn refusal(verdict: &Enforcement) -> Option<ApiError> {
    match verdict {
        Enforcement::Block { code, message, retry_after, .. } => {
            Some(ApiError::rate_limited(code, message.clone(), *retry_after))
        }
        _ => None,
    }
}

/// One evaluated cap, as the page reads it.
fn status_json(status: &BudgetStatus) -> Value {
    json!({
        "scope": status.scope.as_str(),
        "id": status.id,
        "label": status.label,
        "limitUsd": status.limit_usd,
        "spentUsd": status.spent_usd,
        // Not clamped: a cap at 340% should read as 340%.
        "fraction": status.fraction,
        "period": status.period.as_str(),
        "action": status.action.as_str(),
        "periodStart": status.period_start.and_utc().to_rfc3339(),
        "resetsAt": status.resets_at.map(|at| at.and_utc().to_rfc3339()),
        "exceeded": status.exceeded,
        "message": budget_message(status),
    })
}

/// Evaluate one cap against what its scope spent inside the current window.
async fn evaluate(
    state: &AppState,
    scope: BudgetScope,
    id: Option<&str>,
    budget: wp_admin::budgets::Budget,
) -> Result<BudgetStatus, ApiError> {
    let now: NaiveDateTime = state.admin.clock.now();
    let window = period_window(budget.period, now);
    let spent = state
        .admin
        .spend
        .spend(scope, id, window.start)
        .await
        .map_err(|err| ApiError::new(502, "UPSTREAM_UNAVAILABLE", err.to_string()))?;
    Ok(BudgetStatus {
        scope,
        id: id.map(str::to_owned),
        label: None,
        limit_usd: budget.limit_usd,
        spent_usd: spent,
        fraction: if budget.limit_usd > 0.0 {
            spent / budget.limit_usd
        } else {
            0.0
        },
        period: budget.period,
        action: budget.action,
        period_start: window.start,
        resets_at: window.resets_at,
        // `>=`, not `>`: a cap of $20 is spent at $20.
        exceeded: spent >= budget.limit_usd,
    })
}

async fn list(who: UsageView, State(state): State<Arc<AppState>>) -> Reply {
    let row = sqlx::query_as::<_, UserRow>(SELECT_USER)
        .bind(who.user_id())
        .fetch_optional(&state.infra.pool)
        .await?
        .ok_or_else(|| crate::routes::admin::respond::not_found("User"))?;

    let mut statuses = Vec::new();
    if let Some(raw) = row.budget.value() {
        // The stored column is a typed JSON value, so it is re-projected into the shape the
        // one parser reads. A budget written before this port goes through the same path.
        let stored = json!({
            "limitUsd": raw.limit_usd,
            "period": period_name(raw.period),
            "action": action_name(raw.action),
        });
        if let BudgetParse::Budget(budget) = parse_budget(&stored) {
            statuses.push(status_json(
                &evaluate(&state, BudgetScope::User, Some(&row.id), budget).await?,
            ));
        }
    }

    Ok(ok(json!({
        "statuses": statuses,
        // Reported so the UI can state the accuracy ceiling rather than implying the figure is
        // live to the cent.
        "cacheTtlMs": wp_admin::budgets::check::BUDGET_CACHE_TTL_SECS * 1000,
        "periods": ["day", "month", "total"],
        "actions": ["warn", "block"],
    })))
}

/// The caller's own limits. Both fields are optional, and "omitted" means "leave it alone"
/// — which is a different decision from `null` ("clear it").
async fn set_own(who: UsageView, State(state): State<Arc<AppState>>, Json(body): Json<Value>) -> Reply {
    let patch = require_object(&body, "fields to change")?.clone();

    if let Some(raw) = patch.get("budget") {
        match parse_budget(raw).into_result() {
            Ok(Some(budget)) => {
                // The stored shape is the JSON the TypeScript wrote, so a budget set before
                // this port still reads back through the same parser.
                let stored = json!({
                    "limitUsd": budget.limit_usd,
                    "period": budget.period.as_str(),
                    "action": budget.action.as_str(),
                });
                sqlx::query(SET_BUDGET)
                    .bind(who.user_id())
                    .bind(stored)
                    .execute(&state.infra.pool)
                    .await?;
            }
            Ok(None) => {
                sqlx::query(CLEAR_BUDGET)
                    .bind(who.user_id())
                    .execute(&state.infra.pool)
                    .await?;
            }
            Err(err) => return Err(ApiError::from(err)),
        }
    }
    if let Some(raw) = patch.get("rateLimits") {
        sqlx::query(SET_LIMITS)
            .bind(who.user_id())
            .bind(raw.clone())
            .execute(&state.infra.pool)
            .await?;
    }

    Ok(who.acted(ok(json!({ "ok": true }))))
}

#[cfg(test)]
mod tests {
    use super::*;
    use wp_admin::budgets::enforce;
    use wp_admin::budgets::BudgetAction;

    fn status(action: BudgetAction, exceeded: bool) -> BudgetStatus {
        let now = chrono::DateTime::from_timestamp(0, 0).expect("epoch").naive_utc();
        BudgetStatus {
            scope: BudgetScope::User,
            id: Some("user-1".into()),
            label: None,
            limit_usd: 5.0,
            spent_usd: if exceeded { 6.0 } else { 1.0 },
            fraction: if exceeded { 1.2 } else { 0.2 },
            period: wp_admin::BudgetPeriod::Month,
            action,
            period_start: now,
            resets_at: Some(now),
            exceeded,
        }
    }

    /// **Invariant 7.** All three rules, as values: a limit of `0` is rejected, a malformed
    /// value is no budget, and `block` is a 429 that promises no wait.
    #[test]
    fn the_three_budget_rules_hold() {
        // 1. Zero is refused, with the code the operator sees.
        let zero = parse_budget(&json!({"limitUsd": 0}));
        assert!(matches!(zero, BudgetParse::Rejected { .. }));
        let err = zero.into_result().expect_err("a zero cap cannot be stored");
        assert_eq!(err.code(), "INVALID_BUDGET");
        assert_eq!(err.status(), 400);

        // 2. A malformed value is no budget, not an outage.
        for malformed in [
            json!("nonsense"),
            json!({"limitUsd": "abc"}),
            json!({"limitUsd": null}),
            json!([1, 2]),
        ] {
            assert!(
                matches!(parse_budget(&malformed), BudgetParse::None),
                "{malformed}"
            );
        }
        assert!(parse_budget(&json!({"limitUsd": 2.5})).into_result().is_ok());

        // 3. `block` is 429 with no `Retry-After`.
        let verdict = enforce(&[status(BudgetAction::Block, true)]);
        let Some(error) = refusal(&verdict) else {
            panic!("a blocking cap must refuse");
        };
        assert_eq!(error.status(), 429);
        assert_eq!(error.code(), "budget_exceeded");
        assert_eq!(
            error.retry_after(),
            None,
            "the wait is the rest of the period, so a seconds header would be a lie"
        );
        // A `warn` cap never refuses.
        assert!(refusal(&enforce(&[status(BudgetAction::Warn, true)])).is_none());
        // And an unexceeded cap never refuses either.
        assert!(refusal(&enforce(&[status(BudgetAction::Block, false)])).is_none());
    }

    /// The cap message names the scope and the period, and the decimals come from the
    /// **smaller** figure, so a tiny cap does not read as `$0.000106 of $0.000000`.
    #[test]
    fn the_refusal_sentence_is_readable_at_any_scale() {
        let message = budget_message(&status(BudgetAction::Block, true));
        assert!(message.contains("your account"), "{message}");
        assert!(message.contains("month"), "{message}");
        let tiny = wp_admin::budgets::usd_pair(0.000106, 0.000001);
        assert_ne!(tiny.limit, "$0.00", "the smaller figure sets the scale");
    }
}
