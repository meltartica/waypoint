//! `skills`: an uploaded `SKILL.md` bundle.
//!
//! The document is stored **whole** rather than parsed into columns: the body is
//! what gets sent to the model, and re-serialising a parsed copy would corrupt the
//! formatting that makes it readable. The format is the one other agents already
//! read — YAML front matter with `name` and `description`, then markdown — so a file
//! written here works elsewhere and a file from elsewhere works here.
//!
//! `content` is ciphertext. `visibility: "public"` means any account may list and
//! use the skill; it does **not** mean the content is served to anonymous callers.
//! `slug` is unique per owner, so two people may both own `commit-helper`.

use chrono::NaiveDateTime;
use sqlx::FromRow;

/// The `visibility` value that lets every account use a skill.
pub const VISIBILITY_PUBLIC: &str = "public";

/// One row of `skills`.
#[derive(Debug, Clone, FromRow)]
pub struct SkillRow {
    /// Row id.
    pub id: String,
    /// Owner. Kept even when public, so the list can show who wrote it.
    pub user_id: String,
    /// From the front matter, falling back to the filename.
    pub name: String,
    /// From the front matter: when the skill should be used.
    pub description: String,
    /// The whole document, front matter included, as ciphertext.
    pub content: String,
    /// `private` or [`VISIBILITY_PUBLIC`].
    pub visibility: String,
    /// Whether the skill is offered to the model on every request.
    pub active: bool,
    /// Owner-scoped slug.
    pub slug: String,
    /// How often it has been used, for the list.
    pub used_count: i32,
    /// Last use.
    pub last_used: Option<NaiveDateTime>,
    /// Creation time, UTC.
    pub created_at: NaiveDateTime,
    /// Last write, UTC.
    pub updated_at: NaiveDateTime,
}

impl SkillRow {
    /// Routability of the *skill*: readable by `viewer` and switched on.
    ///
    /// Note what `personalize: false` does not do — it suppresses the person blocks
    /// (profile, memory, knowledge, quick answers) but **not** skills, because a
    /// skill is an instruction the user deliberately attached rather than context
    /// about them. A caller that hides skills when personalization is off silently
    /// removes the user's own tooling.
    #[must_use]
    pub fn usable_by(&self, viewer: &str) -> bool {
        self.active && (self.user_id == viewer || self.visibility == VISIBILITY_PUBLIC)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn skill(user_id: &str, visibility: &str) -> SkillRow {
        SkillRow {
            id: "s1".into(),
            user_id: user_id.into(),
            name: "commit-helper".into(),
            description: "Writes commit messages".into(),
            content: "v1:aa:bb:cc".into(),
            visibility: visibility.into(),
            active: true,
            slug: "commit-helper".into(),
            used_count: 0,
            last_used: None,
            created_at: crate::test_support::epoch(),
            updated_at: crate::test_support::epoch(),
        }
    }

    /// Another account may use a public skill and must not see a private one.
    #[test]
    fn a_public_skill_is_usable_by_anyone_and_a_private_one_is_not() {
        assert!(skill("owner", VISIBILITY_PUBLIC).usable_by("stranger"));
        assert!(!skill("owner", "private").usable_by("stranger"));
        assert!(skill("owner", "private").usable_by("owner"));
    }

    /// An inactive skill is never offered, however visible it is.
    #[test]
    fn an_inactive_skill_is_not_offered() {
        let mut row = skill("owner", VISIBILITY_PUBLIC);
        row.active = false;
        assert!(!row.usable_by("owner"));
    }
}
