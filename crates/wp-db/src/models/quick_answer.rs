//! `quick_answers`: a canned reply the user has already settled on.
//!
//! The point is cost: an answer written once does not need a model to write it
//! again. Matching is literal keyword overlap, not embeddings, so it is predictable
//! enough to explain why a given answer was used — a wrong canned answer is worse
//! than a model call.
//!
//! `direct: true` ends the turn in the route's own envelope with zero usage, and a
//! quick answer resolves **before** attachment ingestion, so a canned reply never
//! pays for file extraction or a vision call.
//!
//! ## The unique constraint does not do what it looks like
//!
//! `@@unique([userId, command])` is a Postgres unique index over a nullable column,
//! and **NULLs are distinct** there: every quick answer with no command passes the
//! constraint, however many there are. That is the behaviour the product wants (many
//! slash-less answers, at most one `/refund`), but it is not "at most one row per
//! user" and a reader who assumes it is will write a lookup that returns several.

use chrono::NaiveDateTime;
use sqlx::FromRow;

/// One row of `quick_answers`.
#[derive(Debug, Clone, FromRow)]
pub struct QuickAnswerRow {
    /// Row id.
    pub id: String,
    /// Owner.
    pub user_id: String,
    /// What the user calls it in the list.
    pub title: String,
    /// Comma or newline separated phrases that select this answer.
    ///
    /// A plain text column, deliberately not `String[]`: it is edited as one line in
    /// the UI and parsed on read.
    pub triggers: String,
    /// The answer itself, as ciphertext.
    pub body: String,
    /// Whether the reply skips the model entirely.
    pub direct: bool,
    /// Slash command without the slash, e.g. `refund` for `/refund`.
    pub command: Option<String>,
    /// How often it answered.
    pub uses: i32,
    /// Last use.
    pub last_used: Option<NaiveDateTime>,
    /// Whether it may be matched at all.
    pub active: bool,
    /// Creation time, UTC.
    pub created_at: NaiveDateTime,
    /// Last write, UTC.
    pub updated_at: NaiveDateTime,
}

impl QuickAnswerRow {
    /// The trigger phrases, split on comma or newline and trimmed.
    ///
    /// Parsed here rather than at each matcher so "how a trigger list is spelled"
    /// has one definition. Blank entries are dropped: a trailing comma in the editor
    /// must not become an empty trigger that matches everything.
    #[must_use]
    pub fn trigger_list(&self) -> Vec<&str> {
        self.triggers
            .split([',', '\n'])
            .map(str::trim)
            .filter(|t| !t.is_empty())
            .collect()
    }

    /// True when this answer may be served without a model.
    #[must_use]
    pub const fn is_direct(&self) -> bool {
        self.direct && self.active
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn answer(triggers: &str, direct: bool) -> QuickAnswerRow {
        QuickAnswerRow {
            id: "q1".into(),
            user_id: "u1".into(),
            title: "Refund policy".into(),
            triggers: triggers.into(),
            body: "v1:aa:bb:cc".into(),
            direct,
            command: None,
            uses: 0,
            last_used: None,
            active: true,
            created_at: crate::test_support::epoch(),
            updated_at: crate::test_support::epoch(),
        }
    }

    /// Triggers are split on comma or newline and an empty entry never survives: an
    /// empty trigger would match every message.
    #[test]
    fn trigger_lists_drop_blank_entries() {
        assert_eq!(
            answer("refund, money back\nchargeback", true).trigger_list(),
            vec!["refund", "money back", "chargeback"]
        );
        assert!(answer(" , \n ", true).trigger_list().is_empty());
    }

    /// A non-direct answer still costs a model call, so it must not be served as a
    /// canned reply.
    #[test]
    fn a_non_direct_answer_is_not_served_without_a_model() {
        assert!(answer("refund", true).is_direct());
        assert!(!answer("refund", false).is_direct());
    }
}
