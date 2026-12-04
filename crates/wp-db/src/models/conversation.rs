//! `conversations` and `saved_prompts`: the chat history's two list columns.
//!
//! ## The rule that lives on the row, not in a handler
//!
//! `updated_at` is what the history list sorts by, so **filing, renaming and pinning
//! are metadata and must not move it**. Only appending a message moves it, and the
//! title is derived only on the first turn so a rename is never overwritten. A
//! `PATCH` that let the column default to "now" drops an unfiled chat into "Today"
//! and reorders the sidebar for no reason the user caused, which is why the writer
//! in `queries` takes the timestamp explicitly instead of omitting it.
//!
//! `folder_id` is `ON DELETE SET NULL`: deleting a folder returns its chats to
//! Unfiled. The chats are the user's data and the folder is only a filing decision,
//! so losing the folder must never lose the transcript.

use chrono::NaiveDateTime;
use sqlx::FromRow;

/// One row of `conversations`.
#[derive(Debug, Clone, FromRow)]
pub struct ConversationRow {
    /// Row id.
    pub id: String,
    /// Owner.
    pub user_id: String,
    /// Title. Auto-derived from the first user message, then renameable.
    pub title: String,
    /// Pinned chats sort above everything, regardless of recency.
    pub pinned: bool,
    /// The one folder this chat is filed under, or `None` for unfiled.
    pub folder_id: Option<String>,
    /// Per-conversation system prompt. Null means "use the account-wide one".
    pub system_prompt: Option<String>,
    /// Per-conversation temperature. Null means "client default", which is why
    /// this is a nullable column and not a JSON blob: unset must stay
    /// distinguishable from "set to the default value".
    pub temperature: Option<f64>,
    /// Per-conversation output cap.
    pub max_tokens: Option<i32>,
    /// Creation time, UTC.
    pub created_at: NaiveDateTime,
    /// Last **message** time, UTC. See the module doc.
    pub updated_at: NaiveDateTime,
}

/// One row of `saved_prompts`.
///
/// A snippet, not a template engine: `body` is the text and `title` is what the
/// picker shows. It lives in this module because it is part of the chat surface
/// rather than the prompt cache — the cache stores *answers*, and putting a saved
/// prompt beside it would suggest they expire together.
#[derive(Debug, Clone, FromRow)]
pub struct SavedPromptRow {
    /// Row id.
    pub id: String,
    /// Owner.
    pub user_id: String,
    /// What the picker shows.
    pub title: String,
    /// The prompt text.
    pub body: String,
    /// Creation time, UTC.
    pub created_at: NaiveDateTime,
    /// Last edit, UTC.
    pub updated_at: NaiveDateTime,
}

#[cfg(test)]
mod tests {
    use super::*;

    fn conversation(updated_at: NaiveDateTime) -> ConversationRow {
        ConversationRow {
            id: "c1".into(),
            user_id: "u1".into(),
            title: "New chat".into(),
            pinned: false,
            folder_id: None,
            system_prompt: None,
            temperature: None,
            max_tokens: None,
            created_at: crate::test_support::epoch(),
            updated_at,
        }
    }

    /// Unset generation settings must stay `None`: the client falls back to its own
    /// defaults only when they are null, so a default written into the row would
    /// freeze today's default into every conversation.
    #[test]
    fn unset_generation_settings_are_none() {
        let row = conversation(crate::test_support::epoch());
        assert_eq!(row.temperature, None);
        assert_eq!(row.max_tokens, None);
        assert_eq!(row.system_prompt, None);
    }

    /// Filing a chat is metadata: a folder assignment must be expressible without
    /// touching `updated_at`, which is why the two are separate fields a writer
    /// passes independently.
    #[test]
    fn filing_a_chat_does_not_have_to_move_updated_at() {
        let mut row = conversation(crate::test_support::epoch());
        row.folder_id = Some("f1".into());
        assert_eq!(row.updated_at, crate::test_support::epoch());
    }
}
