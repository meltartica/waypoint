//! `conversation_messages`: one turn of a transcript.
//!
//! Messages live in their own table rather than a JSON blob on `conversations`
//! because a long conversation is appended to constantly: rewriting the whole blob
//! on every turn grows more expensive as the conversation gets longer, which is
//! precisely backwards.
//!
//! `segments` holds the ordered thought / tool / text sequence exactly as the
//! transcript rendered it. Storing only the final text would silently drop the
//! reasoning and the tool calls that produced the answer, so a tool-backed reply
//! would read back as a guess.

use chrono::NaiveDateTime;
use sqlx::FromRow;

use crate::types::JsonColumn;

/// One row of `conversation_messages`.
#[derive(Debug, Clone, FromRow)]
pub struct ConversationMessageRow {
    /// Row id.
    pub id: String,
    /// The conversation. A cascade delete: a message has no meaning alone.
    pub conversation_id: String,
    /// `"user"` or `"assistant"`. Text, not an enum column, so a future role needs
    /// no migration.
    pub role: String,
    /// User messages: exactly what was typed. Assistant messages: plain text only
    /// when the turn had no segments.
    pub content: String,
    /// Assistant only: the ordered `Segment[]` as the client rendered it.
    pub segments: JsonColumn<serde_json::Value>,
    /// User turns: the attached files, **name and size only**. The extracted text
    /// travelled with the request that has already been answered; keeping a copy of
    /// the user's document indefinitely buys nothing the transcript needs.
    pub attachments: JsonColumn<serde_json::Value>,
    /// Assistant only: which provider answered.
    pub provider: Option<String>,
    /// Assistant only: which model answered.
    pub model: Option<String>,
    /// Assistant only: total tokens.
    pub tokens: Option<i32>,
    /// Assistant only: wall time.
    pub latency_ms: Option<i32>,
    /// Assistant only: completion tokens.
    pub output_tokens: Option<i32>,
    /// Assistant only: time to first token. Null on a buffered reply, which is the
    /// only proof a provider actually streamed.
    pub ttft_ms: Option<i32>,
    /// When the turn was appended.
    pub created_at: NaiveDateTime,
}

impl ConversationMessageRow {
    /// True for an assistant turn.
    #[must_use]
    pub fn is_assistant(&self) -> bool {
        self.role == "assistant"
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn message(role: &str) -> ConversationMessageRow {
        ConversationMessageRow {
            id: "m1".into(),
            conversation_id: "c1".into(),
            role: role.into(),
            content: String::new(),
            segments: JsonColumn::absent(),
            attachments: JsonColumn::absent(),
            provider: None,
            model: None,
            tokens: None,
            latency_ms: None,
            output_tokens: None,
            ttft_ms: None,
            created_at: crate::test_support::epoch(),
        }
    }

    /// A tool-call-only turn has no content and no `ttft_ms`; it is still an
    /// assistant message, so the role must decide the rendering, not the columns.
    #[test]
    fn an_empty_assistant_turn_is_still_an_assistant_turn() {
        let row = message("assistant");
        assert!(row.is_assistant());
        assert!(row.content.is_empty());
        assert_eq!(row.ttft_ms, None);
        assert!(!message("user").is_assistant());
    }
}
