//! `memories`: one thing the assistant should remember about the user.
//!
//! Rows rather than one growing paragraph, so a person can delete the one fact that
//! went stale without rewriting the whole block, and so the list can show when each
//! was learned.
//!
//! `content` is **AES-256-GCM ciphertext** (`v1:<iv>:<tag>:<data>`). Two
//! consequences: a row that fails to decrypt must be an error rather than a
//! plausible-looking string fed to a model as instructions, and no key means every
//! write answers `503` instead of storing plaintext.
//!
//! `conversation_id` is a **soft reference with no foreign key**: deleting a
//! conversation must not delete what was learned in it.

use chrono::NaiveDateTime;
use sqlx::FromRow;

/// One row of `memories`.
#[derive(Debug, Clone, FromRow)]
pub struct MemoryRow {
    /// Row id.
    pub id: String,
    /// Owner.
    pub user_id: String,
    /// The fact, as ciphertext.
    pub content: String,
    /// `manual` when the user typed it, `chat` when it was inferred. Kept so the
    /// list can mark the inferences, which are the ones worth reviewing.
    pub source: String,
    /// The conversation that produced it, when one did. Soft reference.
    pub conversation_id: Option<String>,
    /// Whether this is sent with every request. Off means kept but unused.
    pub active: bool,
    /// Creation time, UTC.
    pub created_at: NaiveDateTime,
    /// Last write, UTC.
    pub updated_at: NaiveDateTime,
}

impl MemoryRow {
    /// Only active rows are injected, and only the owner reads them.
    ///
    /// Retrieval is keyword matching over decrypted text, never a vector search: a
    /// wrong canned fact is worse than a model call, so there is one predicate and
    /// it is here rather than spelled out at each call site.
    #[must_use]
    pub const fn is_injectable(&self) -> bool {
        self.active
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// An inactive memory is kept but not sent: that is what lets someone park a
    /// fact while deciding whether it is still true.
    #[test]
    fn an_inactive_memory_is_kept_but_not_injected() {
        let mut row = MemoryRow {
            id: "m1".into(),
            user_id: "u1".into(),
            content: "v1:aaaa:bbbb:cccc".into(),
            source: "chat".into(),
            conversation_id: Some("c1".into()),
            active: true,
            created_at: crate::test_support::epoch(),
            updated_at: crate::test_support::epoch(),
        };
        assert!(row.is_injectable());
        row.active = false;
        assert!(!row.is_injectable());
    }
}
