//! `conversation_folders`: the chat sidebar's one level of filing.
//!
//! Deliberately **flat**: no parent, no nesting. One level answers "which is which"
//! for a personal history, and a tree would add path handling to every rename,
//! delete and move (what happens to a deleted parent's children?) for a payoff
//! nobody asked for. `position` exists so the order is the user's rather than
//! alphabetical — "work, tech, food" is a meaningful order and A-Z is not.
//!
//! `@@unique([userId, name])` stops two folders called "work", which would be
//! indistinguishable in the sidebar and impossible to pick between when moving a
//! chat. A collision is reported (409), never silently suffixed.

use chrono::NaiveDateTime;
use sqlx::FromRow;

/// One row of `conversation_folders`.
#[derive(Debug, Clone, FromRow)]
pub struct ConversationFolderRow {
    /// Row id.
    pub id: String,
    /// Owner. The uniqueness of `name` is scoped to this.
    pub user_id: String,
    /// The folder's name, as the user typed it.
    pub name: String,
    /// Manual sort position, ascending.
    pub position: i32,
    /// Creation time, UTC.
    pub created_at: NaiveDateTime,
    /// Last write, UTC. Renaming a folder does not move any chat's `updated_at`.
    pub updated_at: NaiveDateTime,
}

impl ConversationFolderRow {
    /// The pair the unique constraint covers.
    ///
    /// A collision is a 409 from the route, so the route needs the pair, and
    /// reading it from one place keeps "whose namespace is the name in" from being
    /// re-derived per handler.
    #[must_use]
    pub fn namespace(&self) -> (&str, &str) {
        (self.user_id.as_str(), self.name.as_str())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Two users may both own a folder called "work"; one user may not own two.
    #[test]
    fn a_folder_name_is_scoped_to_its_owner() {
        let mine = ConversationFolderRow {
            id: "f1".into(),
            user_id: "u1".into(),
            name: "work".into(),
            position: 0,
            created_at: crate::test_support::epoch(),
            updated_at: crate::test_support::epoch(),
        };
        assert_eq!(mine.namespace(), ("u1", "work"));
        assert_ne!(mine.namespace(), ("u2", "work"));
    }
}
