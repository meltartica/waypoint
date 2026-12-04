//! One pending Codex sign-in, and the store that holds it between two requests.
//!
//! ## Why this is a row and not a `Map`
//!
//! The TypeScript keeps pending sign-ins in a module-level `Map` inside the `oauth` compose
//! service, and that is the reason it is a separate service at all: the Codex redirect URI is
//! registered against `http://localhost:1455/auth/callback` and cannot be substituted
//! (`AGENTS.md` §11 trap 28), so *something* must own that port, and the state it accumulates
//! lives in that process.
//!
//! A row is strictly better on both counts and costs nothing: the listener can restart without
//! losing a sign-in someone is halfway through, and a replica that starts the flow no longer has
//! to be the replica that receives the callback. The flow's own security does not change — the
//! `state` value is what authorises the capture, exactly as before.
//!
//! ## The lifetime is short and stated once
//!
//! [`SIGN_IN_TTL_MS`] is how long a started sign-in can be completed. It bounds how long a
//! `state` value is a usable grant, so it is the security-relevant number here: reading it from
//! one place means a captured URL cannot outlive the flow that issued it.

use futures::future::BoxFuture;
use serde::{Deserialize, Serialize};

/// How long a started sign-in stays completable: ten minutes.
///
/// Long enough for a slow browser login with a second factor, short enough that an abandoned
/// flow's `state` is not a standing grant.
pub const SIGN_IN_TTL_MS: i64 = 10 * 60 * 1000;

/// Where a sign-in has got to.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SignInStatus {
    /// Started, and the browser has not come back yet.
    Pending,
    /// The callback captured a code.
    Complete,
    /// The provider refused, or the callback carried an error.
    Failed,
    /// Past [`SIGN_IN_TTL_MS`] without completing.
    Expired,
}

impl SignInStatus {
    /// The spelling the dashboard reads.
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Pending => "pending",
            Self::Complete => "complete",
            Self::Failed => "failed",
            Self::Expired => "expired",
        }
    }

    /// True when nothing more will happen to this sign-in.
    pub const fn is_final(self) -> bool {
        matches!(self, Self::Complete | Self::Failed | Self::Expired)
    }
}

/// A sign-in, as stored.
///
/// The `verifier` is the PKCE secret: it never leaves the server, which is why the start
/// handler returns a URL and not a token, and why the poll handler — not the browser — performs
/// the exchange.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SignIn {
    /// The `state` parameter, and the row's key: it is what the callback presents.
    pub state: String,
    /// Who started it, so one operator cannot poll another's result.
    pub user_id: String,
    /// The PKCE verifier, held server-side only.
    pub verifier: String,
    /// The redirect URI the authorize request used, needed again on the exchange.
    pub redirect_uri: String,
    /// When it was started, Unix milliseconds.
    pub started_ms: i64,
    /// Where it has got to.
    pub status: SignInStatus,
    /// The captured authorization code, once the callback arrives.
    pub code: Option<String>,
    /// The provider's refusal, once one arrives.
    pub error: Option<String>,
}

impl SignIn {
    /// A freshly started sign-in.
    pub fn new(
        state: impl Into<String>,
        user_id: impl Into<String>,
        verifier: impl Into<String>,
        redirect_uri: impl Into<String>,
        started_ms: i64,
    ) -> Self {
        Self {
            state: state.into(),
            user_id: user_id.into(),
            verifier: verifier.into(),
            redirect_uri: redirect_uri.into(),
            started_ms,
            status: SignInStatus::Pending,
            code: None,
            error: None,
        }
    }

    /// True once [`SIGN_IN_TTL_MS`] has passed, measured from `started_ms`.
    pub fn is_expired(&self, now_ms: i64) -> bool {
        now_ms.saturating_sub(self.started_ms) > SIGN_IN_TTL_MS
    }

    /// The status as of `now_ms`: a pending row past its lifetime reads as expired without
    /// anyone having to sweep it first.
    ///
    /// Expiry is **derived, not written** by a background task. A sweeper that has not run yet
    /// would otherwise leave a stale row looking usable, and the only thing that matters about
    /// the deadline is what a reader decides at the moment of reading.
    pub fn status_at(&self, now_ms: i64) -> SignInStatus {
        if self.status == SignInStatus::Pending && self.is_expired(now_ms) {
            SignInStatus::Expired
        } else {
            self.status
        }
    }
}

/// The store, as the two sides need it.
///
/// The **start** side writes, the **callback** side claims by `state`, and the **poll** side
/// reads by user. Those are four verbs and no more; anything else would be a store method no
/// caller has.
///
/// ## Why the futures are boxed
///
/// `async fn` in a trait does not yield a future that is provably `Send`, so a generic store
/// cannot be awaited inside an axum handler, whose future must be `Send`. Writing the futures out
/// is what makes this trait usable as `Arc<dyn SignInStore>` in [`crate::callback`] and as a
/// concrete `PgSignInStore` in the routes, from **one** definition rather than a second erased
/// spelling.
pub trait SignInStore: Send + Sync {
    /// Record a started sign-in.
    fn put<'a>(&'a self, sign_in: &'a SignIn) -> BoxFuture<'a, Result<(), String>>;

    /// Claim the pending sign-in for `state` and record the code.
    ///
    /// Answers the claimed row so the caller has the verifier it needs. `None` means no such
    /// state, which is also what a **replayed** callback gets: the claim is a conditional update
    /// on a row that is still pending, so the second delivery of one code finds nothing.
    fn claim<'a>(&'a self, state: &'a str, code: &'a str, now_ms: i64) -> BoxFuture<'a, Option<SignIn>>;

    /// Record a refusal for `state`.
    fn fail<'a>(&'a self, state: &'a str, error: &'a str, now_ms: i64) -> BoxFuture<'a, bool>;

    /// The most recent sign-in for `user_id` that is still inside its lifetime.
    fn latest_for<'a>(&'a self, user_id: &'a str, now_ms: i64) -> BoxFuture<'a, Option<SignIn>>;

    /// Remove a row, so a second poll of the same result finds nothing to exchange again.
    fn clear<'a>(&'a self, state: &'a str) -> BoxFuture<'a, bool>;
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sign_in(started_ms: i64) -> SignIn {
        SignIn::new("state-1", "user-1", "verifier-1", "http://localhost:1455/auth/callback", started_ms)
    }

    /// A pending row past its lifetime reads as expired even though nobody swept it: the
    /// deadline is a property of the row, not of a task having run.
    #[test]
    fn a_pending_sign_in_expires_on_read() {
        let row = sign_in(1_000);
        assert_eq!(row.status_at(1_000), SignInStatus::Pending);
        assert_eq!(row.status_at(1_000 + SIGN_IN_TTL_MS), SignInStatus::Pending);
        assert_eq!(row.status_at(1_000 + SIGN_IN_TTL_MS + 1), SignInStatus::Expired);
    }

    /// A completed row stays complete: the code arrived inside the window, and ageing the row
    /// afterwards must not turn a finished sign-in into an expired one.
    #[test]
    fn a_completed_sign_in_does_not_expire_into_a_failure() {
        let mut row = sign_in(1_000);
        row.status = SignInStatus::Complete;
        row.code = Some("code-1".into());
        assert_eq!(row.status_at(1_000 + SIGN_IN_TTL_MS * 3), SignInStatus::Complete);
    }

    /// The wire spelling is what the dashboard compares against, so it is asserted here rather
    /// than left to a serde attribute somebody can change.
    #[test]
    fn the_status_spellings_are_the_ones_the_ui_reads() {
        assert_eq!(SignInStatus::Pending.as_str(), "pending");
        assert_eq!(SignInStatus::Complete.as_str(), "complete");
        assert_eq!(SignInStatus::Failed.as_str(), "failed");
        assert_eq!(SignInStatus::Expired.as_str(), "expired");
        assert!(SignInStatus::Complete.is_final());
        assert!(!SignInStatus::Pending.is_final());
    }
}
