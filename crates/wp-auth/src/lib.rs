//! Authentication, sessions, TOTP, OIDC and permissions.
//!
//! Ported from `apps/api/src/services/{auth,sessions,second-factor,totp,oidc,
//! oidc-sweep,roles,roles-seed}.ts`, `apps/api/src/services/captcha.ts`,
//! `apps/api/src/middleware/auth.ts`, the role guards in
//! `apps/api/src/routes/users-admin.ts`, and `AGENTS.md` §7, which is the
//! specification for all of it.
//!
//! ## What this crate is, and what it is not
//!
//! It is the **policy** layer: it decides, it does not query. Every function that
//! needed a database row in TypeScript takes that row (or a snapshot of it) as a
//! parameter, and every function that needed an outbound HTTP call takes a trait
//! object whose implementation lives in the wiring crate. That is what makes the
//! whole crate testable offline, which is a hard rule here: `cargo test` must need
//! no network, no database and no Docker.
//!
//! ## The invariants this crate owns
//!
//! Each one has a test named after it, because a test that only proves the code
//! runs is worthless:
//!
//! - `JWT_SECRET` has no fallback and both `.env.example` placeholders are rejected
//!   ([`secret`]).
//! - A refresh token must carry `type: "refresh"`, so a leaked access token cannot
//!   mint a fresh session for ever ([`claims`]); and redeeming one re-reads the user
//!   and the session, so a deleted account and a revoked session both stop it
//!   ([`verify`]).
//! - Signing, expiry and **revocation** are checked in one place, so every surface
//!   that verifies a token inherits the revocation check ([`verify`]).
//! - Login order is captcha → password → 2FA, and the order is the point
//!   ([`login`]).
//! - `hasPassword` comes from the hash prefix, never from null-ness ([`password`]).
//! - TOTP hashes the **counter**, accepts ±1 step and never exits early ([`totp`]).
//! - The id_token allow-list rejects `alg: none` and RS256→HS256, and `azp`/`nonce`
//!   are checked ([`oidc::verify`]).
//! - A redirect target is a local path or nothing ([`redirect`]).
//! - The last role that can administer roles cannot be demoted, checked across
//!   every other role ([`roles`]).
//! - Revoking a session keeps the row; a password change revokes nothing
//!   ([`session`], [`password`]).
//!
//! ## The three TypeScript behaviours this port deliberately tightens
//!
//! 1. `verifyToken` accepted a **refresh** token as an access token: both are signed
//!    with the same secret and the access path never looked at `type`, so a
//!    seven-day credential worked where a 24-hour one was intended. [`verify`]
//!    reads the access claim type and refuses a refresh token.
//! 2. `sanitiseRedirect` rejected `//host` but accepted `/\host`, which browsers
//!    normalise to a protocol-relative URL. [`redirect`] refuses the backslash.
//! 3. `interpretSiteverify` and the ticket/state deadlines compared with `<`, so a
//!    row expiring exactly *now* was still live. Deadlines here are strict (`<=` is
//!    expired), which is the safe side of a one-second window.
//!
//! Everything else is a faithful port, doc comments included, because
//! `docs/rust-porting-guide.md` §7 is right that the comments are where the
//! specification lives.

#![deny(missing_docs)]
#![forbid(unsafe_code)]

pub mod captcha;
pub mod claims;
pub mod jwt;
pub mod login;
pub mod oidc;
pub mod password;
pub mod redirect;
pub mod roles;
pub mod secret;
pub mod seed;
pub mod session;
pub mod totp;
pub mod two_factor;
pub mod verify;

pub use captcha::{CaptchaConfig, CaptchaGate, CaptchaOutcome, CaptchaVerifier, CapClient};
pub use claims::{AccessClaims, ClaimError, RefreshClaims, REFRESH_TYPE};
pub use jwt::{JwtError, ALGORITHM};
pub use login::{authenticate, AccountStore, LoginContext, LoginError, LoginInput, LoginStage};
pub use password::{is_local_password_hash, PasswordVerdict, SSO_HASH_PREFIX};
pub use redirect::{redirect_or_default, sanitise_redirect, DEFAULT_REDIRECT};
pub use roles::{GuardFailure, RoleFacts};
pub use secret::{JwtSecret, SecretError, JWT_SECRET_ENV};
pub use session::{SessionCache, SessionSnapshot, SessionStore, TOUCH_INTERVAL_MS};
pub use verify::{RefreshError, RefreshGrant, VerifiedToken, Verifier, VerifyError};

/// A boxed, `Send` future.
///
/// The trait objects in this crate (`CaptchaVerifier`, `SessionStore`,
/// `AccountStore`, the OIDC transports) each have exactly one asynchronous method.
/// A preserved signature keeps them usable as `&dyn Trait` — which "async fn in
/// trait" does not — and keeps the crate free of a runtime dependency: nothing here
/// spawns a task, it only describes one.
pub type BoxFuture<'a, T> = std::pin::Pin<Box<dyn std::future::Future<Output = T> + Send + 'a>>;

/// Crate name, so the wiring crate can assert it linked the intended artifact.
pub const CRATE: &str = "wp-auth";

/// Test scaffolding shared by this crate's modules.
///
/// Every trait here is synchronous to *test* and asynchronous to *use*, so the
/// tests need a way to drive a future. Pulling in `tokio` for that would add a
/// runtime to a policy crate's test build for one function; [`block_on`] polls the
/// handful of futures in this crate, all of which are ready on the first poll.
#[cfg(test)]
pub(crate) mod test_support {
    use std::future::Future;
    use std::pin::pin;
    use std::task::{Context, Poll, Waker};

    /// Drive one future to completion without a runtime.
    ///
    /// Spins on `Pending` rather than parking: the futures under test resolve
    /// immediately, and a test that parks forever would hang instead of failing.
    pub(crate) fn block_on<F: Future>(future: F) -> F::Output {
        let mut future = pin!(future);
        let mut cx = Context::from_waker(Waker::noop());
        loop {
            match future.as_mut().poll(&mut cx) {
                Poll::Ready(value) => return value,
                Poll::Pending => std::hint::spin_loop(),
            }
        }
    }
}
