//! `knowledge_entries`: facts, policies and references, injected by keyword match.
//!
//! The cheap alternative to putting a whole corpus in every prompt: entries are
//! retrieved by keyword and only the matches travel. `keywords` is a plain text
//! column — space or comma separated — rather than a `String[]`, because it is
//! edited as one line and parsed on read; the Postgres array type would make the
//! keyword match harder to write for no gain.
//!
//! `body` is ciphertext, like everything the user wrote.
//!
//! ## `scope`
//!
//! `private` is this account only; `shared` is readable by every account but
//! **not editable**: another user's row answers 404, not 403, because a 403
//! confirms it exists.

use chrono::NaiveDateTime;
use sqlx::FromRow;

/// The `scope` value that publishes an entry to every account.
pub const SCOPE_SHARED: &str = "shared";

/// The `scope` value for an entry that belongs to its author.
pub const SCOPE_PRIVATE: &str = "private";

/// One row of `knowledge_entries`.
#[derive(Debug, Clone, FromRow)]
pub struct KnowledgeEntryRow {
    /// Row id.
    pub id: String,
    /// Author. Kept even for a shared entry, so the list can say who wrote it.
    pub user_id: String,
    /// Display title.
    pub title: String,
    /// The knowledge itself, as ciphertext.
    pub body: String,
    /// Space or comma separated terms that select this entry.
    pub keywords: String,
    /// [`SCOPE_SHARED`] or [`SCOPE_PRIVATE`].
    pub scope: String,
    /// Whether the entry may be matched at all.
    pub active: bool,
    /// Creation time, UTC.
    pub created_at: NaiveDateTime,
    /// Last write, UTC.
    pub updated_at: NaiveDateTime,
}

impl KnowledgeEntryRow {
    /// True when this row is published to every account.
    #[must_use]
    pub fn is_shared(&self) -> bool {
        self.scope == SCOPE_SHARED
    }

    /// Whether `viewer` may read this row, and whether they may edit it.
    ///
    /// Read and write are separate answers on purpose: a shared entry is readable
    /// by everyone and editable by its author only, and a caller that folds them
    /// into one boolean ends up either hiding shared entries from the people they
    /// were published to or letting anyone rewrite them.
    #[must_use]
    pub fn access_for(&self, viewer: &str) -> (bool, bool) {
        let is_author = self.user_id == viewer;
        (is_author || self.is_shared(), is_author)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn entry(user_id: &str, scope: &str) -> KnowledgeEntryRow {
        KnowledgeEntryRow {
            id: "k1".into(),
            user_id: user_id.into(),
            title: "Refund policy".into(),
            body: "v1:aa:bb:cc".into(),
            keywords: "refund, money back".into(),
            scope: scope.into(),
            active: true,
            created_at: crate::test_support::epoch(),
            updated_at: crate::test_support::epoch(),
        }
    }

    /// A shared entry is readable by everyone and editable by nobody else.
    #[test]
    fn a_shared_entry_is_readable_but_not_editable_by_others() {
        let shared = entry("owner", SCOPE_SHARED);
        assert_eq!(shared.access_for("owner"), (true, true));
        assert_eq!(shared.access_for("stranger"), (true, false));
    }

    /// A private entry is invisible to another account, which is what makes the
    /// 404-rather-than-403 rule expressible.
    #[test]
    fn a_private_entry_is_invisible_to_another_account() {
        let private = entry("owner", SCOPE_PRIVATE);
        assert_eq!(private.access_for("owner"), (true, true));
        assert_eq!(private.access_for("stranger"), (false, false));
    }
}
