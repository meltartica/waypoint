//! Verifying a dashboard token: signature, then expiry, then **revocation**.
//!
//! Ported from `AuthService.verifyToken` in `apps/api/src/services/auth.ts`, and
//! this module is the reason that method looked the way it did.
//!
//! ## Why revocation lives here and nowhere else
//!
//! `verifyToken` is the single gate every authenticated surface goes through — the
//! dashboard middleware *and* the protocol surfaces that accept a dashboard JWT
//! (`requireCaller` in `protocol-auth.ts`). Checking `revoked_at` in the middleware
//! instead would mean that a "Revoke" button ended exactly one of the four ways a
//! token can be presented. So the check is inside the verification call, and here it
//! is not optional: the only constructor is [`Verifier`], whose signature demands a
//! [`SessionStore`]. A caller cannot verify a token without also offering the means
//! to check its session.
//!
//! ## Why the order is visible
//!
//! Signature → expiry → revocation, in that order, because each step is cheaper than
//! the next and because the last one can hit the database. A tampered token must not
//! cost a query, and a token that expired in March must not cost one either; both
//! are tested by asserting the store was never consulted.
//!
//! ## The one thing this refuses that the TypeScript accepted
//!
//! A **refresh** token, presented as an access token. Both kinds are signed with the
//! same secret, and `verifyToken` never looked at `type`, so a seven-day credential
//! worked wherever a 24-hour one was intended — including on the protocol surfaces.
//! [`AccessClaims`] rejects that payload, which makes the access TTL mean what it
//! says. Nothing legitimate is affected: an access token never carries the claim.

use crate::claims::{AccessClaims, ClaimError, RefreshClaims};
use crate::jwt;
use crate::secret::JwtSecret;
use crate::session::{session_for_claim, SessionCache, SessionStore};

/// Why a token was not accepted.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum VerifyError {
    /// Bad structure, bad signature, wrong algorithm, or not an access token.
    Invalid,
    /// Signed correctly and genuinely past its `exp`.
    Expired,
    /// The session it names has been revoked.
    Revoked,
}

impl VerifyError {
    /// The stable machine code a client branches on.
    #[must_use]
    pub const fn code(self) -> &'static str {
        match self {
            Self::Invalid => "INVALID_TOKEN",
            Self::Expired => "TOKEN_EXPIRED",
            Self::Revoked => "SESSION_REVOKED",
        }
    }

    /// Every one of these is 401: the client's action is the same in all three cases.
    #[must_use]
    pub const fn status(self) -> u16 {
        401
    }
}

/// What a verified token establishes.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct VerifiedToken {
    /// The authenticated user.
    pub user_id: String,
    /// The session this sign-in wrote, when the token names one.
    ///
    /// `None` for a token minted before session rows existed. It cannot be listed or
    /// revoked, and the Account page must render it as "not recorded" rather than
    /// guessing the newest row.
    pub session_id: Option<String>,
}

/// The inputs one verification needs.
///
/// A struct rather than five arguments for the reason
/// `docs/rust-porting-guide.md` §2 states (four parameters, else a named struct) —
/// and because the four things travel together on every call.
pub struct Verifier<'a> {
    /// The instance's signing key.
    pub secret: &'a JwtSecret,
    /// The in-process cache that makes a repeated request cost nothing.
    pub cache: &'a SessionCache,
    /// Session rows, supplied by the wiring crate.
    pub store: &'a dyn SessionStore,
    /// Now, Unix **milliseconds**, passed in so tests are not time-dependent.
    pub now_ms: i64,
}

impl Verifier<'_> {
    /// Verify one dashboard token.
    pub async fn verify(&self, token: &str) -> Result<VerifiedToken, VerifyError> {
        // 1. Signature. No database work can happen before this: an unsigned or
        //    tampered token is refused on bytes we already hold.
        let payload = jwt::verify(self.secret, token).map_err(|_| VerifyError::Invalid)?;
        // 2. The payload must be an *access* payload: a refresh token is a longer
        //    credential and is refused here (see the module docs). A payload with no
        //    `exp` is not a credential at all, and "expired" is the fail-closed
        //    reading of that.
        let claims = AccessClaims::from_json(&payload).map_err(|err| match err {
            ClaimError::MissingExpiry => VerifyError::Expired,
            _ => VerifyError::Invalid,
        })?;
        let now_seconds = self.now_ms.div_euclid(1000);
        if now_seconds >= claims.expires_at() {
            return Err(VerifyError::Expired);
        }
        // 3. Revocation, inside verification, so every caller inherits it.
        let session_id = session_for_claim(
            self.cache,
            self.store,
            claims.user_id(),
            claims.claims().session_id.as_deref(),
            self.now_ms,
        )
        .await;
        if claims.claims().session_id.is_some() && session_id.is_none() {
            return Err(VerifyError::Revoked);
        }
        Ok(VerifiedToken {
            user_id: claims.user_id().to_owned(),
            session_id,
        })
    }

    /// Verify one **refresh** token, for `POST /auth/refresh`.
    ///
    /// Three checks beyond the signature, and each is a way a refresh token could outlive
    /// the thing it refreshes:
    ///
    /// 1. **The `type` claim must say `refresh`.** Without it any leaked access token
    ///    mints a fresh 24-hour session indefinitely ([`RefreshClaims`] enforces this).
    /// 2. **The user must still exist.** A refresh token lives for seven days, and in
    ///    that time the account can be deleted. Trusting the claim instead of re-reading
    ///    the row would let a deleted user mint valid 24-hour sessions for a week — the
    ///    one case where "cryptographically valid" and "this session should exist" come
    ///    apart. The row is passed in here rather than read, so the policy is testable
    ///    without a database.
    /// 3. **A session that is named must not be revoked**, or "Revoke" only hides a row
    ///    until the browser renews.
    ///
    /// A refresh token with **no** `sessionId` claim keeps working: it predates session
    /// rows, revoking it is impossible because there is no row, and refusing it would
    /// sign a working session out to enforce a rule that cannot be satisfied.
    pub async fn verify_refresh(
        &self,
        token: &str,
        user_exists: bool,
    ) -> Result<RefreshGrant, RefreshError> {
        let payload = jwt::verify(self.secret, token).map_err(|_| RefreshError::Invalid)?;
        let claims = RefreshClaims::from_json(&payload).map_err(|err| match err {
            ClaimError::MissingExpiry => RefreshError::Expired,
            _ => RefreshError::Invalid,
        })?;
        if self.now_ms.div_euclid(1000) >= claims.claims().expires_at {
            return Err(RefreshError::Expired);
        }
        if !user_exists {
            return Err(RefreshError::UserGone);
        }
        let claimed = claims.session_id();
        let session_id = match claimed {
            Some(_) => session_for_claim(
                self.cache,
                self.store,
                claims.user_id(),
                claimed,
                self.now_ms,
            )
            .await,
            None => None,
        };
        if claimed.is_some() && session_id.is_none() {
            return Err(RefreshError::SessionRevoked);
        }
        Ok(RefreshGrant {
            user_id: claims.user_id().to_owned(),
            session_id,
        })
    }
}

/// What a refresh token is allowed to do.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RefreshGrant {
    /// The user to mint a new pair for.
    pub user_id: String,
    /// The session to carry into the new pair, so renewing does not orphan the row.
    pub session_id: Option<String>,
}

/// Why a refresh token was not accepted.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RefreshError {
    /// Not a refresh token: bad signature, expired, or missing `type: "refresh"`.
    Invalid,
    /// Genuinely past its own (seven-day) expiry.
    Expired,
    /// The account was deleted while the token was still live.
    UserGone,
    /// The session it names was revoked.
    SessionRevoked,
}

impl RefreshError {
    /// The stable machine code.
    ///
    /// `Invalid`, `Expired` and `UserGone` share `REFRESH_TOKEN_INVALID`, because the
    /// route answers "your session has expired, sign in again" for all three and a
    /// distinct code per case would only tell an attacker which of them applied.
    #[must_use]
    pub const fn code(self) -> &'static str {
        match self {
            Self::SessionRevoked => "SESSION_REVOKED",
            Self::Invalid | Self::Expired | Self::UserGone => "REFRESH_TOKEN_INVALID",
        }
    }

    /// 401 for every one: the client's action is to sign in again.
    #[must_use]
    pub const fn status(self) -> u16 {
        401
    }
}

#[cfg(test)]
mod tests;
