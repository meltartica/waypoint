//! `user_personalization`: what the assistant knows about one person, and how it
//! should talk to them.
//!
//! One row per user, upserted on write, because every field here is a standing
//! preference rather than an entry in a list. The text columns hold **ciphertext**:
//! the content says who someone is and how they work, and a database dump that
//! shipped that in the clear is the whole reason this is a table rather than a JSON
//! column on `user_settings`.
//!
//! Two switches that must not be confused: `enabled` is whether this row is sent at
//! all, and the absence of a row is **not** the same as `enabled: false` — an absent
//! row means on, a failed read means off. A reader that defaults to "on" for a row
//! it could not read sends stale personal context to a model.

use chrono::NaiveDateTime;
use sqlx::FromRow;

/// One row of `user_personalization`.
#[derive(Debug, Clone, FromRow)]
pub struct UserPersonalizationRow {
    /// Row id.
    pub id: String,
    /// Owner. Unique: one row per user.
    pub user_id: String,
    /// Instructions that precede everything else in the prompt, as ciphertext.
    pub custom_instructions: Option<String>,
    /// Short factual identity fields, kept as columns so each can be edited
    /// independently and labelled in the prompt.
    pub nickname: Option<String>,
    /// Occupation, as ciphertext.
    pub occupation: Option<String>,
    /// Anything else, as ciphertext.
    pub more_info: Option<String>,
    /// Preset id from the client's tone list. Stored as the id, not the sentence, so
    /// the copy can be reworded later without rewriting everyone's setting.
    pub tone: Option<String>,
    /// Whether this block is sent with requests.
    pub enabled: bool,
    /// Creation time, UTC.
    pub created_at: NaiveDateTime,
    /// Last write, UTC.
    pub updated_at: NaiveDateTime,
}

impl UserPersonalizationRow {
    /// The tone to use, falling back to the documented default.
    #[must_use]
    pub fn tone_or_default(&self) -> &str {
        self.tone.as_deref().filter(|t| !t.is_empty()).unwrap_or("default")
    }

    /// True when this row contributes anything to a prompt.
    ///
    /// `enabled` alone is not enough: an enabled row with every field empty would
    /// add an empty system message, which changes the request prefix and defeats
    /// provider-side prompt caching for no content at all.
    #[must_use]
    pub fn has_content(&self) -> bool {
        [&self.custom_instructions, &self.nickname, &self.occupation, &self.more_info]
            .iter()
            .any(|field| field.as_deref().is_some_and(|v| !v.is_empty()))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn row(enabled: bool, nickname: Option<&str>) -> UserPersonalizationRow {
        UserPersonalizationRow {
            id: "p1".into(),
            user_id: "u1".into(),
            custom_instructions: None,
            nickname: nickname.map(Into::into),
            occupation: None,
            more_info: None,
            tone: None,
            enabled,
            created_at: crate::test_support::epoch(),
            updated_at: crate::test_support::epoch(),
        }
    }

    /// An enabled but empty row must not be sent: an empty system block still
    /// changes the request prefix.
    #[test]
    fn an_empty_personalization_row_contributes_nothing() {
        assert!(!row(true, None).has_content());
        assert!(row(true, Some("Ada")).has_content());
        assert!(!row(true, Some("")).has_content());
    }

    /// A missing tone falls back to the documented default rather than an empty
    /// string, which the client would render as a blank preset.
    #[test]
    fn a_missing_tone_falls_back_to_the_default() {
        assert_eq!(row(true, None).tone_or_default(), "default");
    }
}
