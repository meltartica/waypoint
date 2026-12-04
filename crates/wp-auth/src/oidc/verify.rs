//! id_token verification against the issuer's JWKS.
//!
//! Ported from the `signingKey` / `jwt.verify` / `azp` / `nonce` block of
//! `completeOidcFlow` in `apps/api/src/services/oidc.ts`, with `jsonwebtoken` replaced
//! by `rsa` + `p256` + `spki` because the workspace forbids anything that compiles C.
//!
//! ## What each check is for
//!
//! - **The algorithm allow-list** (`RS|PS|ES` followed by three digits) is what
//!   rejects `alg: none` and the **RS256→HS256 substitution**, where an attacker signs
//!   with the provider's *public* key bytes used as the HMAC secret. Both are decided
//!   before any key material is touched.
//! - **The key is chosen by `kid`**, never guessed from the key that happens to verify:
//!   a token naming a key the JWKS does not publish is refused, which is what makes a
//!   provider's key rotation observable instead of silently permissive.
//! - **`iss`**, **`aud`** and **`azp`**: without `aud`/`azp` a token issued to a
//!   *different* application at the same provider authenticates here, and without `iss`
//!   any provider on the internet could mint one this gateway trusts.
//! - **`exp`/`iat`/`nbf` with 60 seconds of skew**, because clocks disagree slightly and
//!   a rejected login five seconds after the IdP says "now" is a support ticket.
//! - **The stored `nonce`**, compared in constant time. Without it a captured id_token
//!   is replayable for as long as it has not expired.
//!
//! ## What is deliberately not accepted
//!
//! Symmetric algorithms (`HS*`), `none`, and key types this crate cannot verify
//! (`OKP`/EdDSA, `oct`). A JWKS entry of those types is skipped rather than trusted, so
//! a provider that only publishes one produces "no key matches", not a weaker check.

use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine as _;
use rsa::{Pkcs1v15Sign, Pss};
use serde::de::DeserializeOwned;
use serde_json::{Map, Value};
use sha2::{Digest, Sha256};

use super::jwks::PublicKey;
use super::OidcError;

pub use super::jwks::{algorithm_allowed, parse_jwks, select_key, Jwk};

/// Tolerated clock disagreement, in seconds. `AGENTS.md` §7 specifies 60.
pub const CLOCK_SKEW_SECONDS: i64 = 60;

/// Decode one base64url segment and parse it as JSON.
fn decode_json<T: DeserializeOwned>(segment: &str) -> Result<T, OidcError> {
    let bytes = URL_SAFE_NO_PAD
        .decode(segment)
        .map_err(|_| OidcError::InvalidIdToken("segment is not base64url"))?;
    serde_json::from_slice(&bytes).map_err(|_| OidcError::InvalidIdToken("segment is not JSON"))
}


/// The `kid` a token's header names, for a caller that must fetch the key before it can
/// verify. A malformed token answers `None` here; [`verify_id_token`] is what refuses it.
#[must_use]
pub fn token_kid(token: &str) -> Option<String> {
    let header = token.split('.').next()?;
    let bytes = URL_SAFE_NO_PAD.decode(header).ok()?;
    let value: Value = serde_json::from_slice(&bytes).ok()?;
    value
        .get("kid")
        .and_then(Value::as_str)
        .map(str::to_owned)
}

/// Check one signature.
fn verify_signature(key: &PublicKey, alg: &str, message: &[u8], signature: &[u8]) -> bool {
    match (key, alg) {
        (PublicKey::Rsa(key), "RS256") => {
            let digest = Sha256::digest(message);
            key.verify(Pkcs1v15Sign::new::<Sha256>(), &digest, signature).is_ok()
        }
        (PublicKey::Rsa(key), "PS256") => {
            let digest = Sha256::digest(message);
            key.verify(Pss::new::<Sha256>(), &digest, signature).is_ok()
        }
        (PublicKey::P256(key), "ES256") => {
            use p256::ecdsa::signature::Verifier as _;
            match p256::ecdsa::Signature::from_slice(signature) {
                Ok(signature) => key.verify(message, &signature).is_ok(),
                Err(_) => false,
            }
        }
        _ => false,
    }
}

/// What the caller expects the token to say.
pub struct Expected<'a> {
    /// The configured issuer. A token from anywhere else is refused.
    pub issuer: &'a str,
    /// Our client id: the required `aud`, and the only acceptable `azp`.
    pub client_id: &'a str,
    /// The nonce stored for this authorization request.
    pub nonce: &'a str,
    /// The algorithms the provider advertises. Empty means "any allowed algorithm".
    pub algorithms: &'a [String],
    /// Now, Unix **milliseconds**, so tests are not time-dependent.
    pub now_ms: i64,
}

/// The identity an id_token asserts, once every check has passed.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct IdClaims {
    /// `sub`, or the email address when the provider sends no subject.
    pub subject: String,
    /// The email, trimmed and lowercased: it is the account match key.
    pub email: String,
    /// A display name, when the provider sends one.
    pub name: Option<String>,
    /// Every claim, for the role claim the configuration names.
    pub all: Map<String, Value>,
}

/// Verify an id_token and return what it asserts.
pub fn verify_id_token(
    token: &str,
    keys: &[Jwk],
    expected: &Expected<'_>,
) -> Result<IdClaims, OidcError> {
    // ── Structure and algorithm, before any key material is touched.
    let mut parts = token.split('.');
    let (header_b64, payload_b64, signature_b64) = match (parts.next(), parts.next(), parts.next()) {
        (Some(h), Some(p), Some(s)) if !h.is_empty() && !p.is_empty() && !s.is_empty() => (h, p, s),
        _ => return Err(OidcError::InvalidIdToken("not a compact JWS")),
    };
    if parts.next().is_some() {
        return Err(OidcError::InvalidIdToken("not a compact JWS"));
    }
    let header: Map<String, Value> = decode_json(header_b64)?;
    let alg = header
        .get("alg")
        .and_then(Value::as_str)
        .ok_or(OidcError::InvalidIdToken("header names no algorithm"))?;
    if !algorithm_allowed(alg) {
        return Err(OidcError::InvalidIdToken("algorithm not allowed"));
    }
    if !expected.algorithms.is_empty() && !expected.algorithms.iter().any(|named| named == alg) {
        return Err(OidcError::InvalidIdToken("algorithm not advertised by the provider"));
    }

    // ── Signature, against the key the header names.
    let kid = header.get("kid").and_then(Value::as_str);
    let key = select_key(keys, kid, alg)?;
    let signature = URL_SAFE_NO_PAD
        .decode(signature_b64)
        .map_err(|_| OidcError::InvalidIdToken("signature is not base64url"))?;
    let signing_input = format!("{header_b64}.{payload_b64}");
    if !verify_signature(&key.key, alg, signing_input.as_bytes(), &signature) {
        return Err(OidcError::InvalidIdToken("signature did not verify"));
    }

    // ── Claims.
    let claims: Map<String, Value> = decode_json(payload_b64)?;
    check_issuer(&claims, expected.issuer)?;
    check_audience(&claims, expected.client_id)?;
    check_times(&claims, expected.now_ms)?;
    check_nonce(&claims, expected.nonce)?;

    let email = claims
        .get("email")
        .and_then(Value::as_str)
        .map(|value| value.trim().to_lowercase())
        .filter(|value| value.contains('@'))
        .ok_or(OidcError::NoEmail)?;
    let subject = claims
        .get("sub")
        .and_then(Value::as_str)
        .map(str::to_owned)
        .unwrap_or_else(|| email.clone());
    let name = claims.get("name").and_then(Value::as_str).map(str::to_owned);
    Ok(IdClaims { subject, email, name, all: claims })
}

/// `iss` must be the configured issuer.
fn check_issuer(claims: &Map<String, Value>, issuer: &str) -> Result<(), OidcError> {
    let found = claims
        .get("iss")
        .and_then(Value::as_str)
        .ok_or(OidcError::InvalidIdToken("no iss claim"))?;
    // Trailing slashes are the one difference providers are inconsistent about.
    if found.trim_end_matches('/') != issuer.trim_end_matches('/') {
        return Err(OidcError::InvalidIdToken("wrong issuer"));
    }
    Ok(())
}

/// `aud` must contain our client id, and `azp` must be us when present.
fn check_audience(claims: &Map<String, Value>, client_id: &str) -> Result<(), OidcError> {
    let audience = claims
        .get("aud")
        .ok_or(OidcError::InvalidIdToken("no aud claim"))?;
    let ours = match audience {
        Value::String(one) => one == client_id,
        Value::Array(many) => many.iter().any(|entry| entry.as_str() == Some(client_id)),
        _ => false,
    };
    if !ours {
        return Err(OidcError::InvalidIdToken("wrong audience"));
    }
    // A token issued to a different application at the same provider would otherwise
    // work here, which is the attack `azp` exists to stop.
    if let Some(azp) = claims.get("azp").and_then(Value::as_str) {
        if azp != client_id {
            return Err(OidcError::InvalidAzp);
        }
    }
    Ok(())
}

/// `exp`, `nbf` and `iat`, each with [`CLOCK_SKEW_SECONDS`] of tolerance.
fn check_times(claims: &Map<String, Value>, now_ms: i64) -> Result<(), OidcError> {
    let now = now_ms.div_euclid(1000);
    let expires = claims
        .get("exp")
        .and_then(Value::as_i64)
        .ok_or(OidcError::InvalidIdToken("no exp claim"))?;
    if now - CLOCK_SKEW_SECONDS >= expires {
        return Err(OidcError::InvalidIdToken("expired"));
    }
    if let Some(not_before) = claims.get("nbf").and_then(Value::as_i64) {
        if now + CLOCK_SKEW_SECONDS < not_before {
            return Err(OidcError::InvalidIdToken("not valid yet"));
        }
    }
    if let Some(issued) = claims.get("iat").and_then(Value::as_i64) {
        if issued > now + CLOCK_SKEW_SECONDS {
            return Err(OidcError::InvalidIdToken("issued in the future"));
        }
    }
    Ok(())
}

/// The stored nonce, in constant time.
fn check_nonce(claims: &Map<String, Value>, expected: &str) -> Result<(), OidcError> {
    let found = claims.get("nonce").and_then(Value::as_str).unwrap_or_default();
    if found.is_empty() || !wp_core::constant_time_eq_str(found, expected) {
        return Err(OidcError::InvalidNonce);
    }
    Ok(())
}

#[cfg(test)]
mod tests;
