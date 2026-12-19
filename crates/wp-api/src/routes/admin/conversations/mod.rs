//! `/conversations` — chat history, folders and search.
//!
//! Ported from `apps/api/src/routes/conversations.ts`. JWT only, no permission: every row is
//! scoped to the calling user, and the `user_id` filter is in the `WHERE` of every read and
//! every write — knowing an id is never enough to read or modify someone else's history.
//!
//! ## Metadata must not move `updatedAt` (`AGENTS.md` §10)
//!
//! The history list groups and sorts by `updated_at`, so a rename, a pin or a filing that
//! touched it moved the chat into "Today" and made it look like the conversation had just
//! happened. A folder is a drawer you put a chat in, not something the chat did. Only
//! appending messages is activity:
//!
//! | Operation | `updated_at` |
//! |---|---|
//! | `PATCH /{id}` (title, pin, folder, generation settings) | the value it read |
//! | `POST /{id}/messages` | `now()` |
//!
//! And a title is derived **only on the first turn**, so a rename is never overwritten.
//! Both are values here ([`Touched`], [`should_title`]), not comments.
//!
//! ## Route order
//!
//! `folders` and `search` are literals registered ahead of `{id}`. axum prefers a
//! literal segment over a parameter regardless of registration order, but `AGENTS.md` §11
//! trap 13 is the reason the table lists them first anyway: the next router might not be axum.
//!
//! ## Four files, because there are four things here
//!
//! | File | Holds |
//! |---|---|
//! | this one | composition, the row projection, and the two timestamp rules |
//! | [`crud`] | the conversation list, one conversation, create, metadata edit, delete |
//! | [`folders`] | the drawer list and its three writes |
//! | [`messages`] | appending a turn — the only activity — and how a title is derived |
//! | [`search`] | full-text search |

use std::sync::Arc;

use axum::routing::{get, patch, post};
use axum::Router;
use serde_json::{json, Value};
use sqlx::PgPool;
use wp_db::models::conversation::ConversationRow;

use crate::error::ApiError;
use crate::routes::admin::respond::iso;
use crate::state::AppState;

mod crud;
mod folders;
mod messages;
mod search;

/// The `/conversations` subtree.
pub(crate) fn routes() -> Router<Arc<AppState>> {
    Router::new()
        .route("/conversations/folders", get(folders::list).post(folders::add))
        .route(
            "/conversations/folders/{folderId}",
            patch(folders::rename).delete(folders::remove),
        )
        .route("/conversations/search", get(search::find))
        .route("/conversations", get(crud::list).post(crud::add))
        .route(
            "/conversations/{id}",
            get(crud::read).patch(crud::edit).delete(crud::remove),
        )
        .route("/conversations/{id}/messages", post(messages::append))
}

/// What an operation does to `updated_at`.
#[allow(dead_code)] // read by the tests, whose assertions are the reason it exists
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Touched {
    /// The value the handler read, pinned so metadata is not activity.
    ReadValue,
    /// Now, because a turn happened.
    Now,
}

/// The `updated_at` rule per operation. A test asserts both halves.
#[allow(dead_code)]
pub(crate) const METADATA_TOUCH: Touched = Touched::ReadValue;
/// Appending a message is the only activity.
#[allow(dead_code)]
pub(crate) const APPEND_TOUCH: Touched = Touched::Now;

/// Metadata write. `updated_at` is a **bound parameter**, never `now()`.
pub(crate) const METADATA_SQL: &str = "\
UPDATE conversations SET title = COALESCE($3, title), pinned = COALESCE($4, pinned), \
folder_id = CASE WHEN $5 THEN $6 ELSE folder_id END, \
system_prompt = CASE WHEN $7 THEN $8 ELSE system_prompt END, \
updated_at = $9 WHERE id = $1 AND user_id = $2";

/// A turn. `updated_at = now()`, which is what moves the chat to the top of the list.
#[allow(dead_code)] // asserted by the metadata test, beside the rule it implements
pub(crate) const APPEND_TOUCH_SQL: &str =
    "UPDATE conversations SET updated_at = now() WHERE id = $1 AND user_id = $2";

/// One conversation row with its message count, as the list queries return it.
#[derive(sqlx::FromRow)]
pub(crate) struct ConversationListRow {
    #[sqlx(flatten)]
    pub(crate) row: ConversationRow,
    pub(crate) message_count: i64,
}

/// One conversation as the list shows it.
pub(crate) fn item(row: &ConversationRow, count: i64) -> Value {
    json!({
        "id": row.id,
        "title": row.title,
        "pinned": row.pinned,
        "folderId": row.folder_id,
        "createdAt": iso(row.created_at),
        "updatedAt": iso(row.updated_at),
        "messageCount": count,
    })
}

const COUNT: &str = "SELECT count(*)::int8 FROM conversation_messages WHERE conversation_id = $1";

/// How many messages one conversation holds. Two call sites, one statement.
pub(crate) async fn count_messages(pool: &PgPool, id: &str) -> Result<i64, ApiError> {
    Ok(sqlx::query_scalar::<_, i64>(COUNT).bind(id).fetch_one(pool).await?)
}

#[cfg(test)]
mod tests;
