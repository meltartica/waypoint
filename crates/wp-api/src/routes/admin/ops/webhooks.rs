//! `/webhooks` — endpoints, the event catalogue, and the one attempt per delivery.
//!
//! ## No response carries the signing secret
//!
//! [`webhook_json`] answers `hasSecret` and never the value: a signing key you can read back
//! from a list endpoint is not a signing key. The write path accepts one; the read path
//! cannot return one.
//!
//! ## `lastStatus: null` means "never got a response"
//!
//! Deliberately distinct from a real status. A webhook that has never been reached and one
//! that answered `500` are different problems with different fixes, and collapsing them into
//! one column value is how a dead endpoint looks healthy.
//!
//! ## Editing the URL resets the failure count
//!
//! A count is about one address. Keeping it after the address changed reports failures that
//! belong to an endpoint which no longer exists — the same reason a successful delivery
//! resets it.
//!
//! ## `events: []` means every event
//!
//! An allowlist with no entries is the failure mode of a new webhook that quietly subscribes
//! to nothing, so the empty list is documented as "all" and the catalogue is served from
//! `wp-features`' single definition rather than restated here.

use std::sync::Arc;

use axum::extract::{Path, State};
use axum::Json;
use serde_json::{json, Value};

use wp_features::hooks::deliver::{deliver, failure_count_after};
use wp_features::hooks::{event_body, WebhookEvent, WebhookEventType, WebhookTarget};

use crate::routes::admin::gate::SettingsManage;
use crate::routes::admin::respond::{created, invalid, iso_opt, not_found, ok, ok_list, plain, text, Reply};
use crate::state::AppState;

/// One row, scoped by owner: the id alone must not let one user test another's endpoint.
const ONE: &str = "SELECT * FROM webhooks WHERE id = $1 AND user_id = $2";

/// Record what the attempt produced. `last_status` stays null when nothing answered.
const RECORD: &str = "UPDATE webhooks SET last_status = $2, last_error = $3, \
                      last_delivery_at = now(), failure_count = $4 \
                      WHERE id = $1 RETURNING *";

/// `hasSecret` only: a signing key you can read back from a list endpoint is not a signing key.
///
/// One webhooks row. Declared here because `wp-db` does not export a webhook model yet, and a
/// shape this route owns is cheaper than a wire contract nobody else reads. Three fields are
/// never read by this module (`user_id`, `created_at`, `updated_at`) and must still exist:
/// `SELECT *` binds the whole row, and a struct missing a column is a query that fails.
#[derive(Debug, Clone, sqlx::FromRow)]
#[allow(dead_code)] // the unread columns are bound by `SELECT *`, not projected
pub(crate) struct WebhookRecord {
    pub id: String,
    pub user_id: String,
    pub name: String,
    pub url: String,
    pub secret: Option<String>,
    pub events: Vec<String>,
    pub active: bool,
    pub last_delivery_at: Option<chrono::NaiveDateTime>,
    pub last_status: Option<i32>,
    pub last_error: Option<String>,
    pub failure_count: i32,
    pub created_at: chrono::NaiveDateTime,
    pub updated_at: chrono::NaiveDateTime,
}

pub(crate) fn webhook_json(row: &WebhookRecord) -> Value {
    json!({
        "id": row.id,
        "name": row.name,
        "url": row.url,
        "events": row.events,
        "active": row.active,
        "hasSecret": row.secret.is_some(),
        "lastDeliveryAt": iso_opt(row.last_delivery_at),
        // `null` means never got a response, deliberately distinct from a real status.
        "lastStatus": row.last_status,
        "lastError": row.last_error,
        "failureCount": row.failure_count,
    })
}

/// The five events, from `wp-features`' one definition, with the flag that says which of them
/// fan out to every webhook rather than to the caller's own.
pub(crate) async fn events(_: SettingsManage) -> Reply {
    Ok(ok_list(
        wp_features::hooks::KNOWN_EVENTS
            .iter()
            .map(|kind| json!({"type": kind.as_str(), "instanceLevel": kind.is_instance_level()}))
            .collect(),
    ))
}

pub(crate) async fn list(who: SettingsManage, State(state): State<Arc<AppState>>) -> Reply {
    let rows = sqlx::query_as::<_, WebhookRecord>(
        "SELECT * FROM webhooks WHERE user_id = $1 ORDER BY created_at ASC",
    )
    .bind(who.user_id())
    .fetch_all(&state.infra.pool)
    .await?;
    Ok(ok_list(rows.iter().map(webhook_json).collect()))
}

pub(crate) async fn create(
    who: SettingsManage,
    State(state): State<Arc<AppState>>,
    Json(body): Json<Value>,
) -> Reply {
    let name = text(&body, "name").ok_or_else(|| invalid("INVALID_WEBHOOK", "A name is required."))?;
    let url = text(&body, "url").ok_or_else(|| invalid("INVALID_WEBHOOK", "A URL is required."))?;
    if !(url.starts_with("http://") || url.starts_with("https://")) {
        return Err(invalid("INVALID_WEBHOOK", "URL must start with http:// or https://"));
    }
    let events: Vec<String> = body
        .get("events")
        .and_then(Value::as_array)
        .map(|rows| rows.iter().filter_map(Value::as_str).map(str::to_owned).collect())
        .unwrap_or_default();
    let row = sqlx::query_as::<_, WebhookRecord>(
        "INSERT INTO webhooks (id, user_id, name, url, secret, events, active, failure_count, \
         created_at, updated_at) VALUES ($1,$2,$3,$4,$5,$6,$7,0, now(), now()) RETURNING *",
    )
    .bind(uuid::Uuid::new_v4().to_string())
    .bind(who.user_id())
    .bind(name)
    .bind(url)
    .bind(text(&body, "secret"))
    .bind(&events)
    .bind(body.get("active").and_then(Value::as_bool).unwrap_or(true))
    .fetch_one(&state.infra.pool)
    .await?;
    Ok(who.acted(created(webhook_json(&row))))
}

pub(crate) async fn update(
    who: SettingsManage,
    State(state): State<Arc<AppState>>,
    Path(id): Path<String>,
    Json(body): Json<Value>,
) -> Reply {
    // Scoped by owner: the id alone must not let one user edit another's endpoint.
    let url = text(&body, "url");
    let row = sqlx::query_as::<_, WebhookRecord>(
        "UPDATE webhooks SET name = COALESCE($3, name), url = COALESCE($4, url), \
         secret = COALESCE($5, secret), events = COALESCE($6, events), \
         active = COALESCE($7, active), \
         failure_count = CASE WHEN $4::text IS NULL THEN failure_count ELSE 0 END, \
         last_error = CASE WHEN $4::text IS NULL THEN last_error ELSE NULL END, \
         updated_at = now() WHERE id = $1 AND user_id = $2 RETURNING *",
    )
    .bind(&id)
    .bind(who.user_id())
    .bind(text(&body, "name"))
    .bind(url)
    .bind(text(&body, "secret"))
    .bind(body.get("events").and_then(Value::as_array).cloned())
    .bind(body.get("active").and_then(Value::as_bool))
    .fetch_optional(&state.infra.pool)
    .await?
    .ok_or_else(|| not_found("Webhook"))?;
    Ok(who.acted(ok(webhook_json(&row))))
}

pub(crate) async fn remove(
    who: SettingsManage,
    State(state): State<Arc<AppState>>,
    Path(id): Path<String>,
) -> Reply {
    let affected = sqlx::query("DELETE FROM webhooks WHERE id = $1 AND user_id = $2")
        .bind(&id)
        .bind(who.user_id())
        .execute(&state.infra.pool)
        .await?
        .rows_affected();
    if affected == 0 {
        return Err(not_found("Webhook"));
    }
    Ok(who.acted(plain()))
}

/// Send a test event **to this one endpoint**, through the real signing and delivery path.
///
/// Synchronous on purpose: "did my endpoint receive anything" is the whole question a test
/// button answers, and a fire-and-forget dispatch would answer it later, in another request.
///
/// ## Delivered even when the row is inactive or unsubscribed
///
/// The dispatcher filters on `active` and on the event list, and routing a *test* through
/// that filter is how a test button becomes decorative: a webhook subscribed only to
/// `budget.threshold` would click Test, receive nothing, and report success. The test goes
/// straight to [`deliver`], so a pass proves the URL, the signature and the receiver — the
/// three things the button exists to check. Which events then reach it is the filter's job,
/// on the dispatch path, unchanged.
pub(crate) async fn test(
    who: SettingsManage,
    State(state): State<Arc<AppState>>,
    Path(id): Path<String>,
) -> Reply {
    let row: Option<WebhookRecord> = sqlx::query_as(ONE)
        .bind(&id)
        .bind(who.user_id())
        .fetch_optional(&state.infra.pool)
        .await?;
    let row = row.ok_or_else(|| not_found("Webhook"))?;
    let target = WebhookTarget {
        id: row.id.clone(),
        user_id: row.user_id.clone(),
        url: row.url.clone(),
        secret: row.secret.clone(),
        events: row.events.clone(),
        active: row.active,
    };
    let now_ms = state.now_ms();
    let event = WebhookEvent {
        kind: WebhookEventType::RequestFailed,
        user_id: Some(row.user_id.clone()),
        // A **unique** key per click: the throttle exists to collapse real storms, and a
        // second click that delivers nothing makes the button look broken.
        dedupe_key: format!("test:{id}:{now_ms}"),
        payload: json!({
            "test": true,
            "message": "Test delivery from Waypoint. If you can read this, the endpoint works.",
            "webhookId": row.id,
        }),
    };
    let body = event_body(&event, &format!("test-{now_ms}"), now_ms.max(0) as u64);
    let delivery = deliver(&*state.features.webhooks, &target, event.kind, &body).await;
    let stored: WebhookRecord = sqlx::query_as(RECORD)
        .bind(&row.id)
        .bind(delivery.status.map(i32::from))
        .bind(&delivery.error)
        .bind(failure_count_after(row.failure_count, &delivery, false))
        .fetch_one(&state.infra.pool)
        .await?;
    Ok(who.acted(ok(json!({
        "ok": delivery.ok,
        "message": match &delivery.error {
            Some(err) => err.clone(),
            None => "The endpoint answered 2xx.".to_owned(),
        },
        "lastStatus": stored.last_status,
        "lastError": stored.last_error,
        "lastDeliveryAt": iso_opt(stored.last_delivery_at),
        "failureCount": stored.failure_count,
    }))))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn iso_date() -> chrono::NaiveDateTime {
        chrono::DateTime::from_timestamp(0, 0).expect("epoch").naive_utc()
    }

    /// **Invariant 11, webhook half.** A stored signing secret never reaches a response: the
    /// list answers `hasSecret` only, and the flag is a boolean rather than the value.
    #[test]
    fn a_webhook_answers_has_secret_only() {
        let row = WebhookRecord {
            id: "wh-1".into(),
            user_id: "u1".into(),
            name: "ops".into(),
            url: "https://example.test/hook".into(),
            secret: Some("super-secret-signing-key".into()),
            events: vec![],
            active: true,
            last_delivery_at: None,
            last_status: None,
            last_error: None,
            failure_count: 0,
            created_at: iso_date(),
            updated_at: iso_date(),
        };
        let body = webhook_json(&row).to_string();
        assert!(!body.contains("super-secret-signing-key"), "{body}");
        assert!(body.contains("hasSecret"), "{body}");
        assert_eq!(webhook_json(&row)["hasSecret"], json!(true));
        // Never delivered is null, not a status: the two are different problems.
        assert_eq!(webhook_json(&row)["lastStatus"], Value::Null);
    }
}
