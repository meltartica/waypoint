//! DeepSeek's web-API session, and the login gap it documents.
//!
//! Ported from `packages/adapters/src/web-session-manager.ts`.
//!
//! The TS manager is honest about being incomplete: `loginDeepSeek` was a
//! placeholder that returned an empty cookie and a 24-hour expiry with a warning
//! that real login "requires Puppeteer automation (not yet implemented)". That is
//! ported as it is, and the important part is the shape it leaves behind:
//!
//! - [`WebSessionManager::login`] answers [`WebSession::Unavailable`] rather than
//!   pretending to have logged in. A silently-empty cookie is the worst outcome: the
//!   account looks configured and every request 401s with no explanation.
//! - `is_session_valid` and `refresh_if_needed` are real, because they only read the
//!   stored expiry — and they are what an operator's "why did this stop working"
//!   question actually needs.

use std::sync::Arc;

use wp_types::{Account, ProviderName};

use crate::adapter::AdapterError;
use crate::http::Clock;

use super::{status, SessionStatus};

/// A cookie-and-token pair, as a web login produces.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WebSession {
    /// The browser cookie.
    pub session_cookie: String,
    /// The bearer within the session.
    pub session_token: String,
    /// Unix seconds.
    pub expires_at: i64,
}

/// What a login attempt produced.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum LoginOutcome {
    /// A usable session.
    Logged(WebSession),
    /// This provider's login needs browser automation, which this crate does not
    /// do. Reported explicitly rather than as an empty cookie.
    Unavailable {
        /// Why, in operator terms.
        reason: String,
    },
}

/// Manages web-session credentials.
#[derive(Clone)]
pub struct WebSessionManager {
    clock: Arc<dyn Clock>,
}

impl WebSessionManager {
    /// Build it over a clock.
    pub fn new(clock: Arc<dyn Clock>) -> Self {
        Self { clock }
    }

    /// Log in, when the provider has a login this crate can perform.
    pub fn login(
        &self,
        provider: ProviderName,
        _email: &str,
        _password: &str,
    ) -> Result<LoginOutcome, AdapterError> {
        match provider {
            ProviderName::DeepseekWeb => Ok(LoginOutcome::Unavailable {
                reason: "DeepSeek Web login needs browser automation (Puppeteer) and is not \
                         implemented; paste the session cookie and token instead."
                    .to_owned(),
            }),
            other => Err(AdapterError::missing(
                other,
                "web session login is not supported for this provider",
            )),
        }
    }

    /// Whether the stored session may still be used.
    pub fn is_session_valid(&self, account: &Account) -> bool {
        status(account, self.clock.now_unix()).is_live()
    }

    /// The status, for the dashboard's "why is this account red" question.
    pub fn status_of(&self, account: &Account) -> SessionStatus {
        status(account, self.clock.now_unix())
    }

    /// Whether a refresh should be attempted before the next request.
    ///
    /// Five minutes, the same window the TS manager used: a session that expires
    /// mid-generation fails the whole request, and the failure is attributed to the
    /// provider rather than to an expiring cookie.
    pub fn needs_refresh(&self, account: &Account) -> bool {
        self.status_of(account).expires_within(300)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::session::tests_support::account_with_session;

    struct Fixed(i64);

    impl Clock for Fixed {
        fn now_unix(&self) -> i64 {
            self.0
        }
        fn now_ms(&self) -> u64 {
            0
        }
    }

    fn manager(now: i64) -> WebSessionManager {
        WebSessionManager::new(Arc::new(Fixed(now)))
    }

    /// The refresh window is five minutes, and it is measured from the stored ISO
    /// date rather than from a token-seconds field.
    #[test]
    fn a_session_inside_the_refresh_window_is_flagged_before_it_fails_mid_request() {
        let account = account_with_session("2030-01-01T00:00:10Z");
        let now = chrono::DateTime::parse_from_rfc3339("2030-01-01T00:00:00Z")
            .unwrap()
            .timestamp();
        assert!(manager(now).needs_refresh(&account));
        assert!(!manager(now - 3_600).needs_refresh(&account));
    }

    /// A login this crate cannot perform must say so; an empty cookie would look
    /// configured and fail every request instead.
    #[test]
    fn an_unimplemented_web_login_reports_unavailable_rather_than_an_empty_cookie() {
        let outcome = manager(0)
            .login(ProviderName::DeepseekWeb, "a@b.c", "pw")
            .unwrap();
        assert!(matches!(outcome, LoginOutcome::Unavailable { .. }));
    }

    #[test]
    fn an_expired_session_is_not_valid() {
        // 2027-01-15, so the 2020 date is in the past and the 2030 one is not.
        let now = 1_800_000_000;
        assert!(!manager(now).is_session_valid(&account_with_session("2020-01-01T00:00:00Z")));
        assert!(manager(now).is_session_valid(&account_with_session("2030-01-01T00:00:00Z")));
    }
}
