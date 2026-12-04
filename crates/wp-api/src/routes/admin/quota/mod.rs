//! `GET /quota` — the remaining-allowance cards, one per account.
//!
//! Ported from `apps/api/src/routes/quota.ts`. The payload interpretation is
//! `wp-admin::quota`'s and is tested there against recorded payloads; this file owns the two
//! things a route owns: which accounts to ask about, and the wire shape.
//!
//! ## Why the loop is here and not `quota::account_quotas`
//!
//! `account_quotas(&[QuotaAccount], &dyn QuotaReader, now)` takes a **bare trait object**, so
//! the future it returns is not `Send` — a `&dyn Trait` is only `Send` when the trait carries
//! `Sync`, and that signature does not. An axum handler's future **must** be `Send`, so the
//! call cannot be made from a handler at all. The loop below reaches the same seam directly
//! (`state.admin.quota.read`, whose reference is `&(dyn QuotaReader + Send + Sync)`) and
//! interprets the payload with `parse_reading`, which is the same function `account_quotas`
//! calls.
//!
//! ## Every account resolves independently
//!
//! One unreachable provider becomes one card whose `status` is `unavailable` with a reason.
//! A sweep that failed as a batch would blank the page exactly when something is broken,
//! which is when the other providers' numbers matter.
//!
//! ## Three lists, not one
//!
//! `data` is an object: `{accounts, usage, meteredProviders}`. `accounts` is what the
//! *provider* says is left (per account); `usage` is what this gateway served (per provider,
//! all time), which is the only truthful number for a per-token provider or OpenCode Zen,
//! whose credit balance has no API. They are keyed differently, so merging them would
//! misrepresent both. Answering a bare array of cards — which is what this route did — left
//! `data.accounts` undefined and the page printed "No account has a readable meter yet" over
//! five accounts, two of which the gateway had in fact read.

use std::sync::Arc;

use axum::extract::State;
use axum::routing::get;
use axum::Router;
use serde_json::{json, Value};
use wp_admin::quota::payload::parse_reading;
use wp_admin::quota::provider::{has_meter, no_quota_reason, MeterAccount};
use wp_admin::quota::QuotaWindow;
use wp_db::models::account::AccountRow;
use wp_types::ProviderName;

use crate::routes::admin::gate::QuotaView;
use crate::routes::admin::respond::{iso, ok, Reply};
use crate::state::AppState;

mod usage;

use usage::{metered, usage_json, USAGE_SQL, UsageRow};

/// `/quota` reads.
pub(crate) fn routes() -> Router<Arc<AppState>> {
    Router::new().route("/quota", get(list))
}

const ACCOUNTS: &str = "SELECT * FROM accounts ORDER BY provider ASC, priority ASC, created_at ASC";

fn window_json(window: &QuotaWindow) -> Value {
    json!({
        "key": window.key,
        "label": window.label,
        "usedPercent": window.used_percent,
        "remainingPercent": window.remaining_percent,
        "resetAt": window.reset_at,
    })
}

/// A card with no numbers, and the reason it has none.
fn unavailable(
    account_id: &str,
    provider: ProviderName,
    nickname: Option<&str>,
    reason: &str,
    fetched_at: &str,
) -> Value {
    json!({
        "accountId": account_id,
        "provider": provider.as_str(),
        "nickname": nickname,
        "status": "unavailable",
        "reason": reason,
        "plan": null,
        "windows": [],
        "fetchedAt": fetched_at,
    })
}

async fn list(_: QuotaView, State(state): State<Arc<AppState>>) -> Reply {
    let rows = sqlx::query_as::<_, AccountRow>(ACCOUNTS)
        .fetch_all(&state.infra.pool)
        .await?;
    let now = state.admin.clock.now();
    let fetched_at = iso(now);
    let mut cards: Vec<Value> = Vec::with_capacity(rows.len());

    for row in &rows {
        let Some(provider) = ProviderName::ALL
            .iter()
            .copied()
            .find(|provider| provider.as_str() == row.provider)
        else {
            continue;
        };
        if !has_meter(provider) {
            cards.push(unavailable(
                &row.id,
                provider,
                row.nickname.as_deref(),
                no_quota_reason(provider),
                &fetched_at,
            ));
            continue;
        }
        // Three credential fields, borrowed for one call and never projected onto the wire.
        let meter = MeterAccount {
            access_token: row.access_token.as_deref(),
            session_cookie: row.session_cookie.as_deref(),
            org_id: row.org_id.as_deref(),
        };
        let card = match state.admin.quota.read(provider, &meter).await {
            Ok(payload) => match parse_reading(provider, &payload, now) {
                Ok(reading) => json!({
                    "accountId": row.id,
                    "provider": provider.as_str(),
                    "nickname": row.nickname,
                    "status": "ok",
                    "reason": null,
                    "plan": reading.plan,
                    "windows": reading.windows.iter().map(window_json).collect::<Vec<Value>>(),
                    "fetchedAt": fetched_at,
                }),
                Err(err) => unavailable(
                    &row.id,
                    provider,
                    row.nickname.as_deref(),
                    &err.to_string(),
                    &fetched_at,
                ),
            },
            Err(err) => unavailable(
                &row.id,
                provider,
                row.nickname.as_deref(),
                &err.to_string(),
                &fetched_at,
            ),
        };
        cards.push(card);
    }

    // A usage read failure must not cost the cards: they are two different questions, and the
    // one that talks to providers is the slow one.
    let usage = sqlx::query_as::<_, UsageRow>(USAGE_SQL)
        .fetch_all(&state.infra.pool)
        .await
        .unwrap_or_default();

    Ok(ok(json!({
        "accounts": cards,
        "usage": usage_json(usage),
        "meteredProviders": metered(),
    })))
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A card with no numbers says **why**, and carries the same keys as a card with
    /// numbers: an "unavailable" with an empty reason is a card the operator cannot act on,
    /// and a UI reading two shapes is a UI that renders one of them wrong.
    #[test]
    fn an_unavailable_card_carries_its_reason_and_the_full_shape() {
        let card = unavailable(
            "acct-1",
            ProviderName::GithubCopilot,
            Some("work"),
            "the provider publishes no meter",
            "2026-01-01T00:00:00+00:00",
        );
        assert_eq!(card["status"], json!("unavailable"));
        assert_eq!(card["reason"], json!("the provider publishes no meter"));
        assert_eq!(card["provider"], json!("github_copilot"));
        for key in ["accountId", "nickname", "plan", "windows", "fetchedAt"] {
            assert!(card.get(key).is_some(), "{key} is part of the card");
        }
        assert_eq!(card["windows"], json!([]));
    }

    /// The three metered providers are the three with a published allowance API, and the
    /// pay-as-you-go one is not among them — treating it as metered would show a permanent
    /// "unavailable" card.
    #[test]
    fn only_the_published_meters_are_read() {
        assert!(has_meter(ProviderName::Codex));
        assert!(has_meter(ProviderName::GithubCopilot));
        assert!(has_meter(ProviderName::OpencodeGo));
        assert!(!has_meter(ProviderName::OpencodeZen));
        assert!(!has_meter(ProviderName::Openai));
        assert!(!no_quota_reason(ProviderName::OpencodeZen).is_empty());
    }
}
