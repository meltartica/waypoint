//! Finding and reusing text across conversations: server-side search, and the saved-prompt
//! shelf.
//!
//! ## Why the search is server-side
//!
//! The history list is capped at 200 chats, so a client-side filter would silently fail at
//! exactly the size at which someone starts looking. The query matches the title **or** any
//! message body, scoped to the caller, and a blank query answers an empty list without
//! touching the database — which is also the discriminator that proves
//! `/conversations/search` is a literal and not an `{id}` (`AGENTS.md` §11 trap 13).
//!
//! ## Saved prompts
//!
//! A prompt is a title and a body the person reuses across chats. It is not a conversation
//! and not a message: it has no history, no model and no folder, so it gets its own two
//! statements beside the search that a person reaches for when they cannot remember where
//! they wrote something down.

use std::sync::Arc;

use axum::extract::{Path, Query, State};
use axum::Json;
use serde::Deserialize;
use serde_json::{json, Value};
use wp_db::models::conversation::{ConversationRow, SavedPromptRow};

use crate::routes::admin::gate::Who;
use crate::routes::admin::respond::{created, invalid, iso, not_found, ok_list, plain, text, Reply};
use crate::state::AppState;

use super::{count_messages, item};

#[derive(Debug, Deserialize)]
pub(crate) struct SearchQuery {
    #[serde(default)]
    q: String,
}

/// Search title and message content. `DISTINCT` because a chat with three matching messages
/// is still one chat in the list.
pub(crate) async fn find(
    who: Who,
    State(state): State<Arc<AppState>>,
    Query(query): Query<SearchQuery>,
) -> Reply {
    let needle = query.q.trim().to_lowercase();
    if needle.is_empty() {
        return Ok(ok_list(Vec::new()));
    }
    if needle.chars().count() > 200 {
        return Err(invalid("INVALID_SEARCH", "That search is too long."));
    }
    let rows = sqlx::query_as::<_, ConversationRow>(
        "SELECT DISTINCT c.* FROM conversations c \
         LEFT JOIN conversation_messages m ON m.conversation_id = c.id \
         WHERE c.user_id = $1 AND (lower(c.title) LIKE $2 OR lower(m.content) LIKE $2) \
         ORDER BY c.updated_at DESC LIMIT 50",
    )
    .bind(who.user_id())
    .bind(format!("%{needle}%"))
    .fetch_all(&state.infra.pool)
    .await?;
    let mut items = Vec::with_capacity(rows.len());
    for row in &rows {
        items.push(item(row, count_messages(&state.infra.pool, &row.id).await?));
    }
    Ok(ok_list(items))
}

pub(crate) async fn prompts(who: Who, State(state): State<Arc<AppState>>) -> Reply {
    let rows = sqlx::query_as::<_, SavedPromptRow>(
        "SELECT * FROM saved_prompts WHERE user_id = $1 ORDER BY updated_at DESC",
    )
    .bind(who.user_id())
    .fetch_all(&state.infra.pool)
    .await?;
    Ok(ok_list(
        rows.iter()
            .map(|row| {
                json!({
                    "id": row.id, "title": row.title, "body": row.body,
                    "createdAt": iso(row.created_at),
                    "updatedAt": iso(row.updated_at),
                })
            })
            .collect(),
    ))
}

pub(crate) async fn add_prompt(
    who: Who,
    State(state): State<Arc<AppState>>,
    Json(body): Json<Value>,
) -> Reply {
    let title = text(&body, "title")
        .ok_or_else(|| invalid("VALIDATION_ERROR", "A prompt needs a title."))?;
    let body_text = text(&body, "body")
        .ok_or_else(|| invalid("VALIDATION_ERROR", "A prompt needs a body."))?;
    let row = sqlx::query_as::<_, SavedPromptRow>(
        "INSERT INTO saved_prompts (id, user_id, title, body, created_at, updated_at) \
         VALUES ($1,$2,$3,$4, now(), now()) RETURNING *",
    )
    .bind(uuid::Uuid::new_v4().to_string())
    .bind(who.user_id())
    .bind(title)
    .bind(body_text)
    .fetch_one(&state.infra.pool)
    .await?;
    Ok(created(json!({"id": row.id, "title": row.title, "body": row.body})))
}

pub(crate) async fn remove_prompt(
    who: Who,
    State(state): State<Arc<AppState>>,
    Path(prompt_id): Path<String>,
) -> Reply {
    let affected = sqlx::query("DELETE FROM saved_prompts WHERE id = $1 AND user_id = $2")
        .bind(&prompt_id)
        .bind(who.user_id())
        .execute(&state.infra.pool)
        .await?
        .rows_affected();
    if affected == 0 {
        return Err(not_found("Prompt"));
    }
    Ok(plain())
}
