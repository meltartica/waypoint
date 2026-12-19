//! The conversation itself: list, read, create, edit metadata, delete.
//!
//! Every statement carries `AND user_id = $2`, so ownership is a property of the SQL rather
//! than of a handler remembering to check — and a guessed id can never read, edit or delete
//! somebody else's history.
//!
//! ## The metadata edit pins `updated_at`
//!
//! [`edit`] binds the value it read into `updated_at` instead of writing `now()`, because a
//! rename is not activity: the history list groups by that column, so touching it moved a
//! chat from last week into "Today" and made a drawer look like a conversation. The rule is
//! [`super::METADATA_TOUCH`] and the SQL is [`super::METADATA_SQL`], with a test on both.

use std::sync::Arc;

use axum::extract::{Path, State};
use axum::Json;
use serde_json::{json, Value};
use wp_db::models::conversation::ConversationRow;
use wp_db::models::message::ConversationMessageRow;

use crate::routes::admin::gate::Who;
use crate::routes::admin::respond::{created, flag, iso, not_found, ok, ok_list, plain, text, Reply};
use crate::state::AppState;

use super::{count_messages, item, ConversationListRow, METADATA_SQL};

pub(super) const LIST_SQL: &str = "SELECT c.*, k.message_count FROM conversations c \
    LEFT JOIN LATERAL (SELECT count(*)::int8 AS message_count FROM conversation_messages m \
    WHERE m.conversation_id = c.id) k ON true \
    WHERE c.user_id = $1 ORDER BY c.updated_at DESC LIMIT 200";

pub(crate) async fn list(who: Who, State(state): State<Arc<AppState>>) -> Reply {
    let rows = sqlx::query_as::<_, ConversationListRow>(LIST_SQL)
        .bind(who.user_id())
        .fetch_all(&state.infra.pool)
        .await?;
    let items = rows.iter().map(|row| item(&row.row, row.message_count)).collect();
    Ok(ok_list(items))
}

pub(crate) async fn read(
    who: Who,
    State(state): State<Arc<AppState>>,
    Path(id): Path<String>,
) -> Reply {
    let row = sqlx::query_as::<_, ConversationRow>(
        "SELECT * FROM conversations WHERE id = $1 AND user_id = $2",
    )
    .bind(&id)
    .bind(who.user_id())
    .fetch_optional(&state.infra.pool)
    .await?
    .ok_or_else(|| not_found("Conversation"))?;
    let messages = sqlx::query_as::<_, ConversationMessageRow>(
        "SELECT * FROM conversation_messages WHERE conversation_id = $1 ORDER BY created_at ASC",
    )
    .bind(&id)
    .fetch_all(&state.infra.pool)
    .await?;
    let mut body = item(&row, messages.len() as i64);
    let object = body.as_object_mut().expect("object");
    object.insert("systemPrompt".into(), json!(row.system_prompt));
    object.insert("temperature".into(), json!(row.temperature));
    object.insert("maxTokens".into(), json!(row.max_tokens));
    object.insert(
        "messages".into(),
        Value::Array(
            messages
                .iter()
                .map(|message| {
                    json!({
                        "id": message.id,
                        "role": message.role,
                        "content": message.content,
                        "segments": message.segments.value(),
                        "attachments": message.attachments.value(),
                        "provider": message.provider,
                        "model": message.model,
                        "tokens": message.tokens,
                        "latency": message.latency_ms,
                        "outputTokens": message.output_tokens,
                        "ttftMs": message.ttft_ms,
                        "createdAt": iso(message.created_at),
                    })
                })
                .collect(),
        ),
    );
    Ok(ok(body))
}

pub(crate) async fn add(
    who: Who,
    State(state): State<Arc<AppState>>,
    Json(body): Json<Value>,
) -> Reply {
    let title = text(&body, "title").unwrap_or_else(|| "New chat".to_owned());
    let row = sqlx::query_as::<_, ConversationRow>(
        "INSERT INTO conversations (id, user_id, title, pinned, created_at, updated_at) \
         VALUES ($1, $2, $3, false, now(), now()) RETURNING *",
    )
    .bind(uuid::Uuid::new_v4().to_string())
    .bind(who.user_id())
    .bind(title)
    .fetch_one(&state.infra.pool)
    .await?;
    Ok(created(item(&row, 0)))
}

/// Rename, pin, file or clear generation settings. **Metadata: `updated_at` is pinned.**
pub(crate) async fn edit(
    who: Who,
    State(state): State<Arc<AppState>>,
    Path(id): Path<String>,
    Json(body): Json<Value>,
) -> Reply {
    let existing = sqlx::query_as::<_, ConversationRow>(
        "SELECT * FROM conversations WHERE id = $1 AND user_id = $2",
    )
    .bind(&id)
    .bind(who.user_id())
    .fetch_optional(&state.infra.pool)
    .await?
    .ok_or_else(|| not_found("Conversation"))?;

    // A folder id from the body is not trusted to be the caller's: without this check, filing
    // a chat needs only a guessed id to attach it to another user's folder.
    let folder = body.get("folderId").cloned().filter(|value| !value.is_null());
    if let Some(Value::String(folder_id)) = &folder {
        let owned = sqlx::query_scalar::<_, String>(
            "SELECT id FROM conversation_folders WHERE id = $1 AND user_id = $2",
        )
        .bind(folder_id)
        .bind(who.user_id())
        .fetch_optional(&state.infra.pool)
        .await?;
        if owned.is_none() {
            return Err(not_found("Folder"));
        }
    }

    let title = text(&body, "title");
    let pinned = flag(&body, "pinned");
    let folder_id = match &folder {
        Some(Value::String(value)) => Some(value.clone()),
        _ => None,
    };
    let system_prompt = body
        .get("systemPrompt")
        .map(|value| value.as_str().map(str::to_owned));

    let affected = sqlx::query(METADATA_SQL)
        .bind(&id)
        .bind(who.user_id())
        .bind(title)
        .bind(pinned)
        .bind(folder.is_some())
        .bind(folder_id)
        .bind(system_prompt.is_some())
        .bind(system_prompt.flatten())
        // The value just read: filing a chat is not activity. This is
        // `super::METADATA_TOUCH == Touched::ReadValue`, spelled as the bound value it is.
        .bind(existing.updated_at)
        .execute(&state.infra.pool)
        .await?
        .rows_affected();
    if affected == 0 {
        return Err(not_found("Conversation"));
    }
    let row = sqlx::query_as::<_, ConversationRow>(
        "SELECT * FROM conversations WHERE id = $1 AND user_id = $2",
    )
    .bind(&id)
    .bind(who.user_id())
    .fetch_one(&state.infra.pool)
    .await?;
    Ok(ok(item(&row, count_messages(&state.infra.pool, &id).await?)))
}

pub(crate) async fn remove(
    who: Who,
    State(state): State<Arc<AppState>>,
    Path(id): Path<String>,
) -> Reply {
    let affected = sqlx::query("DELETE FROM conversations WHERE id = $1 AND user_id = $2")
        .bind(&id)
        .bind(who.user_id())
        .execute(&state.infra.pool)
        .await?
        .rows_affected();
    if affected == 0 {
        return Err(not_found("Conversation"));
    }
    Ok(plain())
}
