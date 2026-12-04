//! `/memories` — the facts the assistant keeps about one person, as rows.
//!
//! Rows rather than one growing paragraph: a list can be edited one fact at a time, switched
//! off when it stops being true, and attributed back to the conversation it came from. A
//! paragraph can only be read or erased.
//!
//! ## Every statement is scoped by `user_id`
//!
//! In the read **and** in the write, and in the `WHERE` rather than in a preceding check.
//! There is no code path here that can forget whose memory it is touching — including
//! `DELETE /memories`, which clears the caller's own list and nothing else.
//!
//! ## An unreadable row reads as empty
//!
//! `open_safe` on the read path, deliberately: one row written under a key that has since
//! been rotated must not take down the page that exists to fix it. The person retypes the
//! fact and the next save rewrites it under the current key.

use std::sync::Arc;

use axum::extract::{Path, State};
use axum::Json;
use serde_json::{json, Value};
use wp_db::models::memory::MemoryRow;

use crate::routes::admin::gate::Who;
use crate::routes::admin::respond::{
    created, flag, invalid, iso_opt, not_found, ok, plain, text, Reply,
};
use crate::state::AppState;

use super::{cipher, edit_guard};

/// A memory is a sentence or two, not a document.
const MAX_CONTENT: usize = 1_000;

const SELECT: &str = "SELECT * FROM memories WHERE user_id = $1 ORDER BY created_at DESC LIMIT 500";

/// One row as the page reads it: decrypted, or empty when it will not open.
pub(crate) fn memory_json(row: &MemoryRow) -> Value {
    json!({
        "id": row.id,
        "content": cipher().ok().and_then(|crypto| crypto.open_safe(&row.content)).unwrap_or_default(),
        "source": row.source,
        "conversationId": row.conversation_id,
        "active": row.active,
        "createdAt": iso_opt(Some(row.created_at)),
        "updatedAt": iso_opt(Some(row.updated_at)),
    })
}

pub(crate) async fn list(who: Who, State(state): State<Arc<AppState>>) -> Reply {
    let rows = sqlx::query_as::<_, MemoryRow>(SELECT)
        .bind(who.user_id())
        .fetch_all(&state.infra.pool)
        .await?;
    Ok(ok(json!({
        "memories": rows.iter().map(memory_json).collect::<Vec<Value>>(),
        "encryptionAvailable": cipher().is_ok(),
        "active": rows.iter().filter(|row| row.active).count(),
    })))
}

pub(crate) async fn add(
    who: Who,
    State(state): State<Arc<AppState>>,
    Json(body): Json<Value>,
) -> Reply {
    let content = text(&body, "content")
        .ok_or_else(|| invalid("VALIDATION_ERROR", "Write something to remember."))?;
    if content.chars().count() > MAX_CONTENT {
        return Err(invalid(
            "VALIDATION_ERROR",
            format!("Keep a memory under {MAX_CONTENT} characters."),
        ));
    }
    let sealed = cipher()?.seal(&content).map_err(crate::error::ApiError::from)?;
    let row = sqlx::query_as::<_, MemoryRow>(
        "INSERT INTO memories (id, user_id, content, source, conversation_id, active, \
         created_at, updated_at) VALUES ($1,$2,$3,$4,$5,$6, now(), now()) RETURNING *",
    )
    .bind(uuid::Uuid::new_v4().to_string())
    .bind(who.user_id())
    .bind(sealed)
    .bind(text(&body, "source").unwrap_or_else(|| "manual".to_owned()))
    .bind(text(&body, "conversationId"))
    .bind(flag(&body, "active").unwrap_or(true))
    .fetch_one(&state.infra.pool)
    .await?;
    Ok(who.acted(created(memory_json(&row))))
}

pub(crate) async fn edit(
    who: Who,
    State(state): State<Arc<AppState>>,
    Path(id): Path<String>,
    Json(body): Json<Value>,
) -> Reply {
    let existing = sqlx::query_as::<_, MemoryRow>("SELECT * FROM memories WHERE id = $1")
        .bind(&id)
        .fetch_optional(&state.infra.pool)
        .await?
        .ok_or_else(|| not_found("Memory"))?;
    edit_guard(&existing.user_id, who.user_id(), "Memory")?;

    let content = match text(&body, "content") {
        Some(raw) => Some(cipher()?.seal(&raw).map_err(crate::error::ApiError::from)?),
        None => None,
    };
    let row = sqlx::query_as::<_, MemoryRow>(
        "UPDATE memories SET content = COALESCE($3, content), active = COALESCE($4, active), \
         updated_at = now() WHERE id = $1 AND user_id = $2 RETURNING *",
    )
    .bind(&id)
    .bind(who.user_id())
    .bind(content)
    .bind(flag(&body, "active"))
    .fetch_optional(&state.infra.pool)
    .await?
    .ok_or_else(|| not_found("Memory"))?;
    Ok(who.acted(ok(memory_json(&row))))
}

pub(crate) async fn remove(
    who: Who,
    State(state): State<Arc<AppState>>,
    Path(id): Path<String>,
) -> Reply {
    let affected = sqlx::query("DELETE FROM memories WHERE id = $1 AND user_id = $2")
        .bind(&id)
        .bind(who.user_id())
        .execute(&state.infra.pool)
        .await?
        .rows_affected();
    if affected == 0 {
        return Err(not_found("Memory"));
    }
    Ok(who.acted(plain()))
}

/// Forget everything. Scoped by the caller, so this can only ever be one person's list.
pub(crate) async fn clear(who: Who, State(state): State<Arc<AppState>>) -> Reply {
    let removed = sqlx::query("DELETE FROM memories WHERE user_id = $1")
        .bind(who.user_id())
        .execute(&state.infra.pool)
        .await?
        .rows_affected();
    Ok(who.acted(ok(json!({"removed": removed}))))
}
