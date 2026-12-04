//! `sessions`: one row per sign-in.
//!
//! A JWT is stateless, so without this table "where am I signed in" has no answer
//! and "revoke" is cosmetic. The row is **not deleted** on revoke: "this browser
//! was signed out on Tuesday" is the fact worth keeping, and a deleted row cannot
//! say it. Only revoked rows are trimmed, newest fifty kept, so the trim can never
//! sign a device out as a side effect of someone else logging in.

use chrono::NaiveDateTime;
use sqlx::FromRow;

/// One row of `sessions`.
#[derive(Debug, Clone, FromRow)]
pub struct SessionRow {
    /// Row id. Carried as the `sessionId` claim on both tokens from this sign-in,
    /// which is what makes the "current session" flag a comparison and revocation
    /// real.
    pub id: String,
    /// Owning user.
    pub user_id: String,
    /// The browser's `User-Agent`, verbatim. Stored unparsed so a better parser
    /// can reread old rows.
    pub user_agent: Option<String>,
    /// Client address as the proxy saw it.
    pub ip: Option<String>,
    /// Sign-in time.
    pub created_at: NaiveDateTime,
    /// Last presentation of the token. Written on a throttle (at most every five
    /// minutes), never once per request: a write per call turns a screen into a
    /// write amplifier.
    pub last_used_at: Option<NaiveDateTime>,
    /// Non-null once revoked. The row stays.
    pub revoked_at: Option<NaiveDateTime>,
}

impl SessionRow {
    /// True when this session may not be used again.
    ///
    /// Revocation is checked while verifying the token, so every surface inherits
    /// it. A reader that only filters revoked rows out of a **list** leaves the
    /// token itself working, which is how "Revoke" became a UI-only action.
    #[must_use]
    pub const fn is_revoked(&self) -> bool {
        self.revoked_at.is_some()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn session(revoked_at: Option<NaiveDateTime>) -> SessionRow {
        SessionRow {
            id: "s1".into(),
            user_id: "u1".into(),
            user_agent: None,
            ip: None,
            created_at: crate::test_support::epoch(),
            last_used_at: None,
            revoked_at,
        }
    }

    /// A revoked row must read as unusable. Filtering it out of a listing while
    /// still accepting the token is the documented failure mode.
    #[test]
    fn a_revoked_session_is_unusable() {
        assert!(!session(None).is_revoked());
        assert!(session(Some(crate::test_support::epoch())).is_revoked());
    }
}
