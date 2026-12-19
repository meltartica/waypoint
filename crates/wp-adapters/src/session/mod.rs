//! Web-session credentials, and the per-conversation header OpenCode wants.
//!
//! Two unrelated concerns share this module because they share one property: both
//! are *session* state that is not an API key.
//!
//! - [`web`] manages browser-cookie credentials for providers whose only credential
//!   is a login (DeepSeek's web API).
//! - [`opencode`] derives the stable conversation id that OpenCode's router needs.
//!   Without it the gateway cannot reuse a prompt cache or route the request, and
//!   the failure is a slower request rather than an error.
//!
//! ## Why the expiry is a string here
//!
//! `Account.session_expires_at` is an ISO-8601 string while
//! `Account.token_expires_at` is Unix **seconds** (AGENTS.md trap 22). `wp-types`
//! keeps them as distinct newtypes so rendering one as the other does not compile;
//! [`SessionStatus`] is how this module makes the comparison explicit rather than
//! doing date arithmetic at three call sites.

pub mod opencode;
pub mod web;

pub use opencode::{
    headers as opencode_headers, is_free_model as is_free_opencode_model,
    session_id as opencode_session_id, SESSION_HEADER,
};
pub use web::{WebSession, WebSessionManager};

use wp_types::{Account, IsoDate};

/// How a stored web session stands relative to `now`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SessionStatus {
    /// No session is stored at all.
    Absent,
    /// Stored, unreadable as a date, and therefore unusable.
    Unreadable,
    /// Stored and still good.
    Live {
        /// Seconds left.
        remaining_secs: i64,
    },
    /// Stored and past its expiry.
    Expired,
}

impl SessionStatus {
    /// True only for [`SessionStatus::Live`].
    pub fn is_live(self) -> bool {
        matches!(self, SessionStatus::Live { .. })
    }

    /// True when the session expires within `window_secs`.
    ///
    /// A session about to expire needs refreshing *before* the request that would
    /// use it, because the failure lands mid-generation.
    pub fn expires_within(self, window_secs: i64) -> bool {
        matches!(self, SessionStatus::Live { remaining_secs } if remaining_secs <= window_secs)
    }
}

/// Classify `account`'s web session at `now` (Unix seconds).
///
/// A malformed date is [`SessionStatus::Unreadable`] rather than an error: the
/// account row is otherwise usable and a wrong guess here is a request that fails
/// upstream with a status, which is more informative than a panic in a validator.
pub fn status(account: &Account, now: i64) -> SessionStatus {
    let Some(IsoDate(raw)) = account.session_expires_at.as_ref() else {
        return SessionStatus::Absent;
    };
    match chrono::DateTime::parse_from_rfc3339(raw) {
        Ok(expires_at) => {
            let remaining_secs = expires_at.timestamp().saturating_sub(now);
            if remaining_secs > 0 {
                SessionStatus::Live { remaining_secs }
            } else {
                SessionStatus::Expired
            }
        }
        Err(_) => SessionStatus::Unreadable,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::session::tests_support::account_with_session;

    /// Trap 22 in its other half: a session expiry is an ISO string, and comparing it
    /// as if it were Unix seconds put it fifty years out.
    #[test]
    fn a_session_expiry_is_read_as_an_iso_date() {
        let account = account_with_session("2030-01-01T00:00:00Z");
        let now = chrono::DateTime::parse_from_rfc3339("2029-12-31T23:00:00Z")
            .unwrap()
            .timestamp();
        assert!(status(&account, now).is_live());
        assert!(status(&account, now).expires_within(3_600));
        assert!(!status(&account, now + 7_200).expires_within(0));
    }

    #[test]
    fn a_missing_or_malformed_session_is_not_treated_as_live() {
        assert_eq!(
            status(&account_with_session("not a date"), 0),
            SessionStatus::Unreadable
        );
    }
}

#[cfg(test)]
pub(crate) mod tests_support {
    use super::*;
    use std::collections::BTreeMap;
    use wp_types::ProviderName;

    /// A DeepSeek Web account with a session expiry, for the status tests.
    pub fn account_with_session(expires_at: &str) -> Account {
        Account {
            id: "a1".into(),
            created_by_user_id: None,
            provider: ProviderName::DeepseekWeb,
            active: true,
            priority: None,
            last_used_at: None,
            created_at: "2026-01-01T00:00:00Z".into(),
            api_key: None,
            api_key_hash: None,
            oauth_code: None,
            access_token: None,
            refresh_token: None,
            token_expires_at: None,
            session_cookie: Some("cookie=1".into()),
            session_token: Some("session-token".into()),
            session_expires_at: Some(IsoDate(expires_at.to_owned())),
            org_id: None,
            nickname: None,
            endpoint: None,
            custom_headers: None::<BTreeMap<String, String>>,
        }
    }
}
