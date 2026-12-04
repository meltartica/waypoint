//! Token minting: one access token, one refresh token, one session id.
//!
//! Both tokens are signed with the instance key, which has no fallback (`JwtSecret` refuses a
//! default). The **refresh** claim carries `type: "refresh"` — `wp-auth` requires it, or a
//! leaked access token would mint a fresh session for ever — and both carry `sessionId` so a
//! revoke reached inside verification stops the renewal too.

use serde_json::{json, Value};
use wp_auth::claims::Claims;
use wp_auth::{AccessClaims, RefreshClaims};

use crate::state::AppState;

/// How long an access token lives, from `auth.accessTokenTtl`.
pub fn access_ttl_ms(state: &AppState) -> i64 {
    state
        .settings()
        .millis("auth.accessTokenTtl")
        .map(|ms| ms as i64)
        .unwrap_or(24 * 60 * 60 * 1000)
}

/// How long a refresh token lives, from `auth.refreshTokenTtl`.
pub fn refresh_ttl_ms(state: &AppState) -> i64 {
    state
        .settings()
        .millis("auth.refreshTokenTtl")
        .map(|ms| ms as i64)
        .unwrap_or(7 * 24 * 60 * 60 * 1000)
}

/// One access token and one refresh token, signed with the instance key.
pub struct Tokens {
    /// The access token.
    pub access: String,
    /// The refresh token.
    pub refresh: String,
    /// How long the access token lives, in seconds.
    pub expires_in: i64,
    /// The session claim both tokens carry, when there is one.
    pub session_id: Option<String>,
}

/// Mint a pair for `user_id`, carrying `session_id` into both.
pub fn mint(state: &AppState, user_id: &str, session_id: Option<String>) -> Option<Tokens> {
    let now = state.now_ms().div_euclid(1000);
    let access_ttl = access_ttl_ms(state) / 1000;
    let refresh_ttl = refresh_ttl_ms(state) / 1000;
    let access = AccessClaims::new(Claims {
        user_id: user_id.to_owned(),
        session_id: session_id.clone(),
        issued_at: now,
        expires_at: now + access_ttl,
    })
    .to_json()
    .ok()?;
    let refresh = RefreshClaims::new(Claims {
        user_id: user_id.to_owned(),
        session_id: session_id.clone(),
        issued_at: now,
        expires_at: now + refresh_ttl,
    })
    .to_json()
    .ok()?;
    Some(Tokens {
        access: wp_auth::jwt::sign(&state.auth.secret, &access),
        refresh: wp_auth::jwt::sign(&state.auth.secret, &refresh),
        expires_in: access_ttl,
        session_id,
    })
}

/// The JSON a signed-in client receives.
pub fn token_json(tokens: &Tokens) -> Value {
    json!({
        "accessToken": tokens.access,
        "refreshToken": tokens.refresh,
        "expiresIn": tokens.expires_in,
        "sessionId": tokens.session_id,
    })
}

