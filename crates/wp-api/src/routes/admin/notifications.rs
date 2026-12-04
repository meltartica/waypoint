//! `/notifications` — the bell, stored per person instead of per browser.
//!
//! The panel used to be `localStorage`, so the record of "the price sync failed" or
//! "that key was revoked" existed only in the tab that saw it: sign in on a phone and the
//! bell was empty, even though the event was about the account and not the device. These
//! four routes make the list a row per person.
//!
//! **No permission gate.** A bell shows its reader their own rows and nothing else. The
//! permissions in this app guard somebody *else's* data (`accounts.manage`, `users.view`),
//! and requiring one here would mean a viewer could not read the refusal of their own
//! request. Every statement binds `user_id` from the caller's token, so no id in a request
//! can name another person.
//!
//! **Not an audited change.** A coarse audit entry is written for every mutation that does
//! not describe itself, and a toast is not an administrative act: marking these responses
//! [`Audited`] keeps a session's twenty notifications out of the trail that exists to
//! answer "who changed this account".
//!
//! **Repeats fold, they do not pile up.** A retry that fails six times writes the same
//! sentence repeatedly; a repeat inside [`FOLD_SECONDS`] increments `count` on the newest
//! matching row instead of burying the rest of the list.

use std::sync::Arc;

use axum::extract::{Query, State};
use axum::routing::{get, post};
use axum::response::Response;
use axum::{Json, Router};
use serde::Deserialize;
use serde_json::{json, Value};
use sqlx::PgPool;
use wp_db::models::notification::NotificationRow;

use crate::error::ApiError;
use crate::middleware::audit::Audited;
use crate::routes::admin::gate::Who;
use crate::routes::admin::respond::{created, invalid, iso, ok, Reply};
use crate::state::AppState;

/// How many rows a bell keeps. The same figure the browser store used, applied on the way
/// in so the table cannot grow with every retry an operator lives through.
const KEEP: i64 = 100;
/// How many rows one page asks for by default, and the most it may ask for.
const PAGE: i64 = 50;
const PAGE_MAX: i64 = 100;
/// Repeats inside this window fold into the newest identical row.
const FOLD_SECONDS: i32 = 3;

/// A zero would match only a row written in the same instant, silently disabling the fold;
/// a negative is rejected by `make_interval`. Stated here as a build error rather than in a
/// test, because a test asserting a constant against itself reads as a passing check.
const _: () = assert!(FOLD_SECONDS > 0);
/// A stored message is one line in one panel; anything longer is a bug upstream.
const MESSAGE_MAX: usize = 500;
const SOURCE_MAX: usize = 32;

/// The four levels a toast uses, and the only four a row may hold. The panel maps a level
/// to an icon and a colour, so an unknown string would be a row with no icon at all.
const LEVELS: [&str; 4] = ["success", "error", "warning", "info"];

const LIST_SQL: &str = "SELECT id, user_id, level, message, source, count, read_at, created_at \
     FROM notifications WHERE user_id = $1 ORDER BY created_at DESC, id DESC LIMIT $2";
const UNREAD_SQL: &str = "SELECT count(*)::int8 FROM notifications \
     WHERE user_id = $1 AND read_at IS NULL";
const FOLD_SQL: &str = "UPDATE notifications SET count = count + 1, read_at = NULL, created_at = now() \
     WHERE id = (SELECT id FROM notifications WHERE user_id = $1 AND level = $2 AND message = $3 \
     AND created_at > now() - make_interval(secs => $4) ORDER BY created_at DESC, id DESC LIMIT 1) \
     RETURNING id";
const INSERT_SQL: &str = "INSERT INTO notifications (id, user_id, level, message, source, count, created_at) \
     VALUES ($1, $2, $3, $4, $5, 1, now()) RETURNING id";
const READ_ALL_SQL: &str =
    "UPDATE notifications SET read_at = now() WHERE user_id = $1 AND read_at IS NULL";
const CLEAR_SQL: &str = "DELETE FROM notifications WHERE user_id = $1";
const PRUNE_SQL: &str = "DELETE FROM notifications WHERE user_id = $1 AND id NOT IN \
     (SELECT id FROM notifications WHERE user_id = $1 ORDER BY created_at DESC, id DESC LIMIT $2)";

pub(crate) fn routes() -> Router<Arc<AppState>> {
    Router::new()
        .route("/notifications", get(list).post(record).delete(clear))
        .route("/notifications/read", post(read_all))
}

#[derive(Debug, Deserialize)]
pub(crate) struct ListQuery {
    limit: Option<i64>,
}

/// One row, in the shape the panel reads.
pub(crate) fn row_json(row: &NotificationRow) -> Value {
    json!({
        "id": row.id,
        "level": row.level,
        "message": row.message,
        "source": row.source,
        "count": row.count,
        "read": !row.is_unread(),
        // Milliseconds: the panel computes "just now" / "3m ago" itself, and a client
        // that had to parse an ISO string to draw "3m ago" would be one timezone bug
        // away from "in 5 hours". `atIso` is there for anything that wants an instant.
        "at": row.created_at.and_utc().timestamp_millis(),
        "atIso": iso(row.created_at),
    })
}

/// A message that is present, trimmed, non-empty and inside the cap.
fn message_of(raw: Option<&str>) -> Option<String> {
    let text = raw?.trim();
    if text.is_empty() || text.chars().count() > MESSAGE_MAX {
        return None;
    }
    Some(text.to_owned())
}

/// One of the four levels, defaulting to `info`.
///
/// A caller that sends `"fatal"` gets `info` rather than a refusal: the level is
/// decoration on a message the user has already seen as a toast, and dropping their
/// notification because the badge colour was unknown would be the worse trade.
fn level_of(raw: Option<&str>) -> &'static str {
    let asked = raw.map(str::trim).unwrap_or_default();
    LEVELS.iter().copied().find(|level| *level == asked).unwrap_or("info")
}

/// Where the row came from, truncated to something a panel column can hold.
fn source_of(raw: Option<&str>) -> Option<String> {
    let text = raw?.trim();
    if text.is_empty() {
        return None;
    }
    Some(text.chars().take(SOURCE_MAX).collect())
}

async fn list(who: Who, State(state): State<Arc<AppState>>, Query(query): Query<ListQuery>) -> Reply {
    let limit = query.limit.unwrap_or(PAGE).clamp(1, PAGE_MAX);
    let pool = &state.infra.pool;
    let rows: Vec<NotificationRow> = sqlx::query_as(LIST_SQL)
        .bind(who.user_id())
        .bind(limit)
        .fetch_all(pool)
        .await
        .map_err(|err| ApiError::from(wp_db::Error::from(err)))?;
    let items: Vec<Value> = rows.iter().map(row_json).collect();
    let unread = unread(pool, who.user_id()).await?;
    Ok(ok(json!({ "items": items, "unread": unread })))
}

/// One notification, as the client reports it.
#[derive(Debug, Deserialize)]
pub(crate) struct NewNotification {
    level: Option<String>,
    message: Option<String>,
    source: Option<String>,
}

async fn record(
    who: Who,
    State(state): State<Arc<AppState>>,
    Json(body): Json<NewNotification>,
) -> Reply {
    let message = message_of(body.message.as_deref())
        .ok_or_else(|| invalid("VALIDATION_ERROR", "A notification needs a message of its own."))?;
    let level = level_of(body.level.as_deref());
    let source = source_of(body.source.as_deref());
    let pool = &state.infra.pool;

    let folded: Option<String> = sqlx::query_scalar(FOLD_SQL)
        .bind(who.user_id())
        .bind(level)
        .bind(&message)
        .bind(FOLD_SECONDS)
        .fetch_optional(pool)
        .await
        .map_err(|err| ApiError::from(wp_db::Error::from(err)))?;
    if let Some(id) = folded {
        // A fold changes `count`, which the panel shows. Nothing was added, so there is
        // nothing to prune.
        return Ok(described(created(json!({ "id": id, "folded": true })), &who));
    }

    let id = uuid::Uuid::new_v4().to_string();
    sqlx::query(INSERT_SQL)
        .bind(&id)
        .bind(who.user_id())
        .bind(level)
        .bind(&message)
        .bind(source.as_deref())
        .execute(pool)
        .await
        .map_err(|err| ApiError::from(wp_db::Error::from(err)))?;
    // Best effort: a bell one row over a hundred is not worth failing a request the user
    // never asked for.
    let _ = sqlx::query(PRUNE_SQL)
        .bind(who.user_id())
        .bind(KEEP)
        .execute(pool)
        .await;
    Ok(described(created(json!({ "id": id, "folded": false })), &who))
}

async fn read_all(who: Who, State(state): State<Arc<AppState>>) -> Reply {
    let marked = sqlx::query(READ_ALL_SQL)
        .bind(who.user_id())
        .execute(&state.infra.pool)
        .await
        .map(|done| done.rows_affected())
        .map_err(|err| ApiError::from(wp_db::Error::from(err)))?;
    Ok(described(ok(json!({ "marked": marked })), &who))
}

async fn clear(who: Who, State(state): State<Arc<AppState>>) -> Reply {
    let deleted = sqlx::query(CLEAR_SQL)
        .bind(who.user_id())
        .execute(&state.infra.pool)
        .await
        .map(|done| done.rows_affected())
        .map_err(|err| ApiError::from(wp_db::Error::from(err)))?;
    Ok(described(ok(json!({ "deleted": deleted })), &who))
}

async fn unread(pool: &PgPool, user_id: &str) -> Result<i64, ApiError> {
    sqlx::query_scalar(UNREAD_SQL)
        .bind(user_id)
        .fetch_one(pool)
        .await
        .map_err(|err| ApiError::from(wp_db::Error::from(err)))
}

/// Mark a response as already described, so the coarse audit writer passes it by.
///
/// The stamp is [`Audited`] and **not** an audit row: a notification says what the gateway
/// just told this person, which is not a change to anything. Twenty entries per session
/// would make the trail unreadable, and the trail is the evidence.
fn described(response: Response, who: &Who) -> Response {
    let mut response = who.acted(response);
    response.extensions_mut().insert(Audited);
    response
}

#[cfg(test)]
mod tests;
