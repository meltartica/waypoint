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

#[derive(sqlx::FromRow)]
struct ListRow {
    #[sqlx(flatten)]
    row: ConversationFolderRow,
    chat_count: i64,
}

pub(super) const LIST_SQL: &str = "SELECT f.*, COALESCE(k.chat_count, 0)::int8 AS chat_count \
    FROM conversation_folders f \
    LEFT JOIN LATERAL (SELECT count(*)::int8 AS chat_count FROM conversations c \
    WHERE c.folder_id = f.id AND c.user_id = f.user_id) k ON true \
    WHERE f.user_id = $1 ORDER BY f.position ASC, f.name ASC";

pub(crate) async fn list(who: Who, State(state): State<Arc<AppState>>) -> Reply {
    let rows = sqlx::query_as::<_, ListRow>(LIST_SQL)
        .bind(who.user_id())
        .fetch_all(&state.infra.pool)
        .await?;
    let items = rows
        .iter()
        .map(|row| {
            json!({
                "id": row.row.id,
                "name": row.row.name,
                "position": row.row.position,
                "count": row.chat_count,
            })
        })
        .collect();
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
