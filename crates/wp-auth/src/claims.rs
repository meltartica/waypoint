//! The two token payloads, as two types.
//!
//! Ported from `AuthPayload` and `refreshTokenClaims` in
//! `apps/api/src/services/auth.ts`.
//!
//! ## Why two types and not one struct with an `Option<String>`
//!
//! The whole security value of a refresh token is that it is *not* an access token
//! and an access token is *not* a refresh token. Both are signed with the same
//! secret, so a single struct with a `type: Option<String>` field would let any
//! caller forget the check — which is exactly what the TypeScript did on the access
//! path: `verifyToken` never looked at `type`, so a leaked access token could be
//! replayed at `/auth/refresh` for ever, and a leaked *refresh* token worked as a
//! 24-hour bearer credential even though seven days was the intended exposure.
//!
//! Here [`AccessClaims`] and [`RefreshClaims`] are separate types over one shared
//! payload, and the only constructors are the two parsers, each of which enforces
//! its own rule. A refresh payload cannot be read as access claims and an access
//! payload cannot be read as refresh claims, so forgetting the check does not
//! type-check.

use serde::{Deserialize, Serialize};

/// The claim value that marks a refresh token.
pub const REFRESH_TYPE: &str = "refresh";

/// Why a token payload could not be read as the claims it was asked for.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ClaimError {
    /// Not a JSON object, or a field of the wrong type.
    Malformed,
    /// No `userId`: the token names nobody, so it authenticates nobody.
    MissingUserId,
    /// No `exp`: a token that never expires is not a credential, it is a key.
    MissingExpiry,
    /// Present on the wire, but not as the token kind that was asked for.
    WrongTokenType,
}

/// The payload both token kinds share.
///
/// `session_id` is `None` for a token minted before session rows existed. That is
/// the honest description of such a token: it is a valid credential, it simply
/// cannot be listed or revoked. Callers must not substitute a "most recent session"
/// guess for it — that labels the wrong browser as the current one exactly when two
/// sign-ins happen close together.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Claims {
    /// The user the token was issued to.
    pub user_id: String,
    /// The session row this sign-in wrote, when one was written.
    pub session_id: Option<String>,
    /// Issued-at, Unix seconds.
    pub issued_at: i64,
    /// Expiry, Unix seconds. Always present: see [`ClaimError::MissingExpiry`].
    pub expires_at: i64,
}

/// What a verified **access** token says about its bearer.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AccessClaims(Claims);

/// What a verified **refresh** token says about its bearer.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RefreshClaims(Claims);

/// The wire shape. One serde type, two validated projections.
#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct WireClaims {
    user_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    session_id: Option<String>,
    #[serde(rename = "type", default, skip_serializing_if = "Option::is_none")]
    kind: Option<String>,
    #[serde(default)]
    iat: Option<i64>,
    exp: Option<i64>,
}

/// Read a payload, reporting the kind it carried (if any).
fn parse(bytes: &[u8]) -> Result<(Claims, Option<String>), ClaimError> {
    let wire: WireClaims = serde_json::from_slice(bytes).map_err(|_| ClaimError::Malformed)?;
    let user_id = wire.user_id.ok_or(ClaimError::MissingUserId)?;
    if user_id.is_empty() {
        return Err(ClaimError::MissingUserId);
    }
    let expires_at = wire.exp.ok_or(ClaimError::MissingExpiry)?;
    Ok((
        Claims {
            user_id,
            session_id: wire.session_id.filter(|id| !id.is_empty()),
            issued_at: wire.iat.unwrap_or(0),
            expires_at,
        },
        wire.kind,
    ))
}

/// Serialize a payload, optionally stamping the token kind.
fn to_json(claims: &Claims, kind: Option<&str>) -> Result<Vec<u8>, ClaimError> {
    let wire = WireClaims {
        user_id: Some(claims.user_id.clone()),
        session_id: claims.session_id.clone(),
        kind: kind.map(str::to_owned),
        iat: Some(claims.issued_at),
        exp: Some(claims.expires_at),
    };
    serde_json::to_vec(&wire).map_err(|_| ClaimError::Malformed)
}

impl AccessClaims {
    /// Wrap a payload that is already known to be an access token.
    #[must_use]
    pub const fn new(claims: Claims) -> Self {
        Self(claims)
    }

    /// Read a verified access-token payload.
    ///
    /// A payload carrying `type: "refresh"` is **rejected**: it is a longer-lived
    /// credential and accepting it here would silently extend the access window to
    /// the refresh window.
    pub fn from_json(bytes: &[u8]) -> Result<Self, ClaimError> {
        let (claims, kind) = parse(bytes)?;
        if kind.as_deref() == Some(REFRESH_TYPE) {
            return Err(ClaimError::WrongTokenType);
        }
        Ok(Self(claims))
    }

    /// The payload as JWT bytes. No `type` claim is ever written.
    pub fn to_json(&self) -> Result<Vec<u8>, ClaimError> {
        to_json(&self.0, None)
    }

    /// The claims.
    #[must_use]
    pub const fn claims(&self) -> &Claims {
        &self.0
    }

    /// The owning user.
    #[must_use]
    pub fn user_id(&self) -> &str {
        &self.0.user_id
    }

    /// Expiry, Unix seconds.
    #[must_use]
    pub const fn expires_at(&self) -> i64 {
        self.0.expires_at
    }
}

impl RefreshClaims {
    /// Wrap a payload that is already known to be a refresh token.
    #[must_use]
    pub const fn new(claims: Claims) -> Self {
        Self(claims)
    }

    /// Read a verified refresh-token payload.
    ///
    /// The `type` claim is **required**. Without this check any access token — one
    /// leaked from a log, a proxy, a browser extension — mints a fresh 24-hour
    /// session indefinitely, which turns a 24-hour exposure into a permanent one.
    pub fn from_json(bytes: &[u8]) -> Result<Self, ClaimError> {
        let (claims, kind) = parse(bytes)?;
        if kind.as_deref() != Some(REFRESH_TYPE) {
            return Err(ClaimError::WrongTokenType);
        }
        Ok(Self(claims))
    }

    /// The payload as JWT bytes, stamped `type: "refresh"`.
    pub fn to_json(&self) -> Result<Vec<u8>, ClaimError> {
        to_json(&self.0, Some(REFRESH_TYPE))
    }

    /// The claims.
    #[must_use]
    pub const fn claims(&self) -> &Claims {
        &self.0
    }

    /// The owning user.
    #[must_use]
    pub fn user_id(&self) -> &str {
        &self.0.user_id
    }

    /// The session this sign-in wrote, if any.
    ///
    /// `None` is meaningful and must keep working: a token that names no session
    /// predates session rows, so refusing it would sign out a working session to
    /// enforce a rule that cannot be satisfied.
    #[must_use]
    pub fn session_id(&self) -> Option<&str> {
        self.0.session_id.as_deref()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn claims(session: Option<&str>) -> Claims {
        Claims {
            user_id: "u1".into(),
            session_id: session.map(str::to_owned),
            issued_at: 1000,
            expires_at: 2000,
        }
    }

    /// The invariant: a refresh payload needs the `type` claim, and an access
    /// payload does not have one — so an access token presented as a refresh token
    /// is refused rather than minting a new session.
    #[test]
    fn a_refresh_token_requires_the_type_claim_so_an_access_token_cannot_renew() {
        let access = AccessClaims::new(claims(Some("s1")));
        let access_json = access.to_json().expect("bytes");
        assert_eq!(
            RefreshClaims::from_json(&access_json),
            Err(ClaimError::WrongTokenType),
            "an access token must not be usable as a refresh token"
        );

        let refresh = RefreshClaims::new(claims(Some("s1")));
        let refresh_json = refresh.to_json().expect("bytes");
        let parsed = RefreshClaims::from_json(&refresh_json).expect("a stamped token is a refresh");
        assert_eq!(parsed.user_id(), "u1");
        assert_eq!(parsed.session_id(), Some("s1"));
    }

    /// The mirror rule, added in this port: the TypeScript access path never looked
    /// at `type`, so a seven-day refresh token worked as a 24-hour bearer token.
    #[test]
    fn a_refresh_token_is_refused_as_an_access_token() {
        let refresh_json = RefreshClaims::new(claims(None)).to_json().expect("bytes");
        assert_eq!(
            AccessClaims::from_json(&refresh_json),
            Err(ClaimError::WrongTokenType)
        );
        let access_json = AccessClaims::new(claims(None)).to_json().expect("bytes");
        assert!(!String::from_utf8_lossy(&access_json).contains("\"type\""));
        let value: serde_json::Value = serde_json::from_slice(&access_json).expect("json");
        assert_eq!(value["userId"], "u1");
        assert_eq!(value["exp"], 2000);
        assert!(value.get("sessionId").is_none(), "an absent session claim is not written");
    }

    /// A token with no session claim keeps working: `None` is a value, not a
    /// failure. This is the pre-session-rows credential.
    #[test]
    fn a_payload_without_a_session_claim_keeps_its_meaning() {
        let json = AccessClaims::new(claims(None)).to_json().expect("bytes");
        let parsed = AccessClaims::from_json(&json).expect("parses");
        assert_eq!(parsed.claims().session_id, None);
        // An empty string is treated as absent rather than as a session id nobody
        // could ever have written.
        let blank = br#"{"userId":"u1","sessionId":"","exp":1}"#;
        assert_eq!(AccessClaims::from_json(blank).expect("parses").claims().session_id, None);
    }

    /// A payload that names nobody or never expires is not a credential.
    #[test]
    fn a_payload_needs_a_user_and_an_expiry() {
        assert_eq!(AccessClaims::from_json(br#"{"exp":1}"#), Err(ClaimError::MissingUserId));
        assert_eq!(AccessClaims::from_json(br#"{"userId":""}"#), Err(ClaimError::MissingUserId));
        assert_eq!(
            AccessClaims::from_json(br#"{"userId":"u1"}"#),
            Err(ClaimError::MissingExpiry)
        );
        assert_eq!(AccessClaims::from_json(b"not json"), Err(ClaimError::Malformed));
    }
}
