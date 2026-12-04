//! The credential-expiry sweep: alert before a token dies, not after.
//!
//! `credential.expiring` is an **instance-level** event, so it goes to every active
//! webhook rather than to one person's. The window is 24 hours, because that is the
//! shortest notice that still lets somebody re-authorise an OAuth account without a gap
//! in service.
//!
//! ## The dedupe window is a day, not a minute
//!
//! The TypeScript used a 60-second window while sweeping every six hours, so the window
//! could never suppress anything: the same account alerted four times a day for as long as
//! it stayed inside the window. Here the window is [`DEDUPE_WINDOW_MS`] — **one alert per
//! account per day** — which is what "don't repeat yourself" was for. Recorded as a
//! deviation in `docs/rust-port-findings.md`; the interval and the window have to be
//! chosen together or the throttle is decoration.
//!
//! ## Only a token with a deadline
//!
//! An API-key account has no `token_expires_at`, so it can never expire and never alerts.
//! A row already expired is not alerted either: the request path fails it loudly, and an
//! alert about something that has already happened is noise at the moment the operator is
//! busiest.

use serde_json::{json, Value};
use wp_db::models::{account::AccountRow, webhook::WebhookRow};
use wp_features::hooks::deliver::deliver;
#[cfg(test)]
use wp_features::hooks::deliver::failure_count_after;
use wp_features::hooks::{
    event_body, targets_for, Dedupe, WebhookDelivery, WebhookEvent, WebhookEventType,
    WebhookTarget,
};

use crate::state::AppState;

/// How far ahead an expiry is alerted.
pub const WINDOW_SECONDS: i64 = 24 * 60 * 60;

/// How long one account's alert is suppressed after it fires.
pub const DEDUPE_WINDOW_MS: u64 = 24 * 60 * 60 * 1000;

const EXPIRING_SQL: &str = "SELECT * FROM accounts WHERE active AND token_expires_at IS NOT NULL \
     AND token_expires_at > $1 AND token_expires_at <= $2 ORDER BY token_expires_at ASC LIMIT 200";
const HOOKS_SQL: &str = "SELECT * FROM webhooks WHERE active ORDER BY created_at ASC";
const RECORD_SQL: &str = "UPDATE webhooks SET last_status = $2, last_error = $3, \
     last_delivery_at = now(), failure_count = CASE WHEN $4 THEN 0 ELSE failure_count + 1 END, \
     updated_at = now() WHERE id = $1";

/// One sweep, answering how many alerts were delivered.
pub async fn tick(state: &AppState, dedupe: &Dedupe) -> usize {
    let now_seconds = state.infra.now_seconds();
    let accounts = match sqlx::query_as::<_, AccountRow>(EXPIRING_SQL)
        .bind(now_seconds)
        .bind(now_seconds + WINDOW_SECONDS)
        .fetch_all(&state.infra.pool)
        .await
    {
        Ok(rows) => rows,
        Err(err) => {
            tracing::warn!(error = %err, "the expiring credentials could not be read");
            return 0;
        }
    };
    if accounts.is_empty() {
        return 0;
    }
    let targets = match hooks(state).await {
        Some(targets) if !targets.is_empty() => targets,
        _ => return 0,
    };
    let now_ms = state.now_ms().max(0) as u64;
    let mut delivered = 0;
    for account in &accounts {
        let event = event_of(account, now_seconds);
        // Once per account, before the per-hook loop: the throttle is about the account,
        // so one window covers every webhook that will hear about it.
        if !dedupe.allow(&event.dedupe_id(), now_ms) {
            continue;
        }
        let event_id = format!("credential-expiring-{}", account.id);
        let body = event_body(&event, &event_id, now_ms);
        for target in targets_for(&targets, &event) {
            let outcome = deliver(&*state.features.webhooks, target, event.kind, &body).await;
            record(state, &target.id, &outcome).await;
            delivered += 1;
        }
    }
    delivered
}

/// The active webhooks, as targets. A read failure is no targets: an alert that nobody
/// hears is better than a sweep that stops.
async fn hooks(state: &AppState) -> Option<Vec<WebhookTarget>> {
    match sqlx::query_as::<_, WebhookRow>(HOOKS_SQL)
        .fetch_all(&state.infra.pool)
        .await
    {
        Ok(rows) => Some(rows.iter().map(target_of).collect()),
        Err(err) => {
            tracing::warn!(error = %err, "the webhooks could not be read");
            None
        }
    }
}

/// One row as a delivery target.
fn target_of(row: &WebhookRow) -> WebhookTarget {
    WebhookTarget {
        id: row.id.clone(),
        user_id: row.user_id.clone(),
        url: row.url.clone(),
        secret: row.secret.clone(),
        events: row.events.clone(),
        active: row.active,
    }
}

/// The event for one account.
fn event_of(account: &AccountRow, now_seconds: i64) -> WebhookEvent {
    let expires_at = i64::from(account.token_expires_at.unwrap_or_default());
    let hours_left = (expires_at - now_seconds) as f64 / 3600.0;
    let payload: Value = json!({
        "accountId": account.id,
        "provider": account.provider,
        "email": account.email,
        "nickname": account.nickname,
        "expiresAt": expires_at,
        "hoursLeft": (hours_left * 10.0).round() / 10.0,
    });
    WebhookEvent {
        kind: WebhookEventType::CredentialExpiring,
        // Instance-level: every active webhook hears it, because a dead account is
        // everybody's outage.
        user_id: None,
        dedupe_key: format!("account:{}", account.id),
        payload,
    }
}

/// Store what the attempt produced.
///
/// The increment is in SQL rather than read-modify-write: two webhooks finishing at once
/// would otherwise both write the count they read, and one failure would vanish.
async fn record(state: &AppState, id: &str, outcome: &WebhookDelivery) {
    let done = sqlx::query(RECORD_SQL)
        .bind(id)
        .bind(outcome.status.map(i32::from))
        .bind(&outcome.error)
        .bind(outcome.ok)
        .execute(&state.infra.pool)
        .await;
    if let Err(err) = done {
        tracing::warn!(error = %err, webhook = id, "a credential alert's result was not stored");
    }
}

/// The failure counter rule, re-exported for the test that pins it.
#[cfg(test)]
fn counted(current: i32, outcome: &WebhookDelivery) -> i32 {
    failure_count_after(current, outcome, false)
}

#[cfg(test)]
mod tests;
