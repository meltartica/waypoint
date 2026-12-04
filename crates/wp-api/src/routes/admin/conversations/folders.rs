//! `/conversations/folders` — the drawers a chat can be filed in.
//!
//! `@@unique([userId, name])` is the rule, and it is a **409** rather than a second row:
//! two folders called "work" cannot be told apart in a sidebar, so the insert uses
//! `ON CONFLICT DO NOTHING` and the empty result becomes `DUPLICATE`.
//!
//! `folders` is a literal segment registered ahead of `{id}`, so `GET /conversations/folders`
//! is never read as a conversation with the id "folders" (`AGENTS.md` §11 trap 13).
//!
//! Deleting a folder is `ON DELETE SET NULL` on `conversations.folder_id`: the chats survive
//! as unfiled, because deleting a drawer must not delete what is in it.

use std::sync::Arc;

use axum::extract::{Path, State};
use axum::Json;
use serde_json::{json, Value};
use wp_db::models::folder::ConversationFolderRow;

use crate::routes::admin::gate::Who;
use crate::routes::admin::respond::{conflict, created, invalid, not_found, ok, ok_list, plain, text, Reply};
use crate::state::AppState;

pub(crate) async fn list(who: Who, State(state): State<Arc<AppState>>) -> Reply {
    let rows = sqlx::query_as::<_, ConversationFolderRow>(
        "SELECT * FROM conversation_folders WHERE user_id = $1 ORDER BY position ASC, name ASC",
    )
    .bind(who.user_id())
    .fetch_all(&state.infra.pool)
    .await?;
    let mut items = Vec::with_capacity(rows.len());
    for row in &rows {
        let count = sqlx::query_scalar::<_, i64>(
            "SELECT count(*)::int8 FROM conversations WHERE folder_id = $1 AND user_id = $2",
        )
        .bind(&row.id)
        .bind(who.user_id())
        .fetch_one(&state.infra.pool)
        .await?;
        items.push(json!({
            "id": row.id, "name": row.name, "position": row.position, "count": count,
        }));
    }
    Ok(ok_list(items))
}

/// Create a folder. A duplicate name is a 409, decided by the unique index rather than by a
/// read-then-write, which would race two clicks into two rows.
pub(crate) async fn add(
    who: Who,
    State(state): State<Arc<AppState>>,
    Json(body): Json<Value>,
) -> Reply {
    let name = text(&body, "name")
        .ok_or_else(|| invalid("VALIDATION_ERROR", "A folder needs a name."))?;
    let position = body.get("position").and_then(Value::as_i64).unwrap_or(0) as i32;
    let row = sqlx::query_as::<_, ConversationFolderRow>(
        "INSERT INTO conversation_folders (id, user_id, name, position, created_at, updated_at) \
         VALUES ($1,$2,$3,$4, now(), now()) ON CONFLICT (user_id, name) DO NOTHING RETURNING *",
    )
    .bind(uuid::Uuid::new_v4().to_string())
    .bind(who.user_id())
    .bind(&name)
    .bind(position)
    .fetch_optional(&state.infra.pool)
    .await?
    .ok_or_else(|| {
        conflict(
            "DUPLICATE",
            format!("A folder called \"{name}\" already exists."),
        )
    })?;
    Ok(created(json!({"id": row.id, "name": row.name, "position": row.position, "count": 0})))
}

pub(crate) async fn rename(
    who: Who,
    State(state): State<Arc<AppState>>,
    Path(folder_id): Path<String>,
    Json(body): Json<Value>,
) -> Reply {
    let name = text(&body, "name")
        .ok_or_else(|| invalid("VALIDATION_ERROR", "A folder needs a name."))?;
    let row = sqlx::query_as::<_, ConversationFolderRow>(
        "UPDATE conversation_folders SET name = $3, updated_at = now() \
         WHERE id = $1 AND user_id = $2 RETURNING *",
    )
    .bind(&folder_id)
    .bind(who.user_id())
    .bind(&name)
    .fetch_optional(&state.infra.pool)
    .await?
    .ok_or_else(|| not_found("Folder"))?;
    Ok(ok(json!({"id": row.id, "name": row.name, "position": row.position, "count": 0})))
}

pub(crate) async fn remove(
    who: Who,
    State(state): State<Arc<AppState>>,
    Path(folder_id): Path<String>,
) -> Reply {
    let affected = sqlx::query("DELETE FROM conversation_folders WHERE id = $1 AND user_id = $2")
        .bind(&folder_id)
        .bind(who.user_id())
        .execute(&state.infra.pool)
        .await?
        .rows_affected();
    if affected == 0 {
        return Err(not_found("Folder"));
    }
    Ok(plain())
}
