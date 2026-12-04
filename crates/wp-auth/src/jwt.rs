//! HS256 signing and verification, without `jsonwebtoken`.
//!
//! Ported from the `jwt.sign` / `jwt.verify` calls in
//! `apps/api/src/services/auth.ts`. The library is not ported: `jsonwebtoken`
//! depends on `ring`, whose build script compiles C through `cc-rs`, and in this
//! build environment `cl.exe` cannot spawn its own front-end from inside a cargo
//! build script — so any crate that pulls `ring` fails the whole workspace build.
//! HS256 is HMAC-SHA256 over the signing input and a base64url encode of the
//! digest, which is about thirty lines with `hmac`, `sha2` and `base64` already in
//! the workspace.
//!
//! ## What is checked here, and what is not
//!
//! **Only the signature and the algorithm.** Expiry belongs to
//! [`crate::verify`], which also owns revocation, because the two must happen in a
//! stated order and a caller that skipped revocation must not be able to claim it
//! verified the token. Nothing in this module decides whether a token may be *used*.
//!
//! ## The algorithm is pinned, not negotiated
//!
//! `alg` comes from the token's own header, which is attacker-controlled, so it is
//! compared against [`ALGORITHM`] and nothing else. `alg: "none"` and the
//! RS256→HS256 substitution (signing with the public key bytes as the HMAC secret)
//! are the two classic JWT forgeries; both are a header this check refuses before
//! any key material is touched.

use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine as _;
use hmac::{Hmac, Mac};
use sha2::Sha256;

use crate::secret::JwtSecret;

/// The only algorithm this instance signs or accepts.
pub const ALGORITHM: &str = "HS256";

/// A compact JWS has exactly three dot-separated segments.
pub const SEGMENTS: usize = 3;

/// Why a token could not be signed or verified.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum JwtError {
    /// Not three dot-separated base64url segments.
    Malformed,
    /// A well-formed token whose `alg` is not [`ALGORITHM`].
    UnsupportedAlgorithm(String),
    /// The HMAC did not match: expired tokens are **not** this variant.
    BadSignature,
    /// The signature verified and the payload is not UTF-8 JSON bytes.
    BadPayload,
}

impl JwtError {
    /// The stable machine code, shared by every token failure.
    ///
    /// One code for all of them on purpose: an attacker learns nothing from being
    /// told whether a token was malformed or signed with an old secret, and every
    /// client action is the same (sign in again).
    #[must_use]
    pub const fn code(&self) -> &'static str {
        "INVALID_TOKEN"
    }
}

/// The digest of `input` under `secret`, base64url encoded.
fn signature(secret: &JwtSecret, input: &str) -> String {
    let mut mac =
        Hmac::<Sha256>::new_from_slice(secret.as_bytes()).expect("HMAC accepts any key length");
    mac.update(input.as_bytes());
    URL_SAFE_NO_PAD.encode(mac.finalize().into_bytes())
}

/// Sign `payload` (already JSON bytes) into a compact JWS.
///
/// The header is a constant, so it cannot be made to carry an unexpected `alg` or a
/// `kid` that a verifier might trust.
#[must_use]
pub fn sign(secret: &JwtSecret, payload: &[u8]) -> String {
    let header = URL_SAFE_NO_PAD.encode(br#"{"alg":"HS256","typ":"JWT"}"#);
    let body = URL_SAFE_NO_PAD.encode(payload);
    let input = format!("{header}.{body}");
    let tag = signature(secret, &input);
    format!("{input}.{tag}")
}

/// Split a compact JWS into its three segments.
fn segments(token: &str) -> Result<(&str, &str, &str), JwtError> {
    let mut parts = token.split('.');
    let header = parts.next().ok_or(JwtError::Malformed)?;
    let payload = parts.next().ok_or(JwtError::Malformed)?;
    let tag = parts.next().ok_or(JwtError::Malformed)?;
    if parts.next().is_some() || header.is_empty() || payload.is_empty() || tag.is_empty() {
        return Err(JwtError::Malformed);
    }
    Ok((payload, tag, header))
}

/// Decode the header and return its `alg`.
fn header_algorithm(header: &str) -> Result<String, JwtError> {
    let bytes = URL_SAFE_NO_PAD
        .decode(header)
        .map_err(|_| JwtError::Malformed)?;
    let value: serde_json::Value =
        serde_json::from_slice(&bytes).map_err(|_| JwtError::Malformed)?;
    match value.get("alg").and_then(serde_json::Value::as_str) {
        Some(alg) => Ok(alg.to_owned()),
        None => Err(JwtError::Malformed),
    }
}

/// The token's advertised algorithm, for a caller that wants to log or route by it.
pub fn algorithm_of(token: &str) -> Result<String, JwtError> {
    let (_, _, header) = segments(token)?;
    header_algorithm(header)
}

/// Check the signature and return the raw payload bytes.
///
/// The comparison is [`Mac::verify_slice`], which is constant time: a prefix of a
/// correct signature must not be distinguishable from a wrong one by how long the
/// answer took.
pub fn verify(secret: &JwtSecret, token: &str) -> Result<Vec<u8>, JwtError> {
    let (payload, tag, header) = segments(token)?;
    let alg = header_algorithm(header)?;
    if alg != ALGORITHM {
        return Err(JwtError::UnsupportedAlgorithm(alg));
    }
    let input = format!("{header}.{payload}");
    let mut mac =
        Hmac::<Sha256>::new_from_slice(secret.as_bytes()).expect("HMAC accepts any key length");
    mac.update(input.as_bytes());
    let tag = URL_SAFE_NO_PAD
        .decode(tag)
        .map_err(|_| JwtError::Malformed)?;
    mac.verify_slice(&tag)
        .map_err(|_| JwtError::BadSignature)?;
    URL_SAFE_NO_PAD
        .decode(payload)
        .map_err(|_| JwtError::BadPayload)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn secret() -> JwtSecret {
        JwtSecret::from_secret("a-test-secret-that-is-long-enough").expect("valid")
    }

    /// The pair must round-trip byte for byte: the payload is JSON and the caller
    /// parses it, so a re-encode here would be a place for a claim to change.
    #[test]
    fn a_signed_payload_verifies_unchanged() {
        let payload = br#"{"userId":"u1","exp":99}"#;
        let token = sign(&secret(), payload);
        assert_eq!(token.split('.').count(), SEGMENTS);
        assert_eq!(verify(&secret(), &token).expect("verifies"), payload);
        assert_eq!(algorithm_of(&token).expect("header"), ALGORITHM);
    }

    /// A single flipped byte anywhere — payload or tag — is a rejection, and a
    /// near-miss signature is not a "probably fine".
    #[test]
    fn a_tampered_token_is_refused() {
        let token = sign(&secret(), br#"{"userId":"u1"}"#);
        let (header, payload, tag) = {
            let mut parts = token.split('.');
            (parts.next().unwrap(), parts.next().unwrap(), parts.next().unwrap())
        };
        let forged_payload = URL_SAFE_NO_PAD.encode(br#"{"userId":"admin"}"#);
        let forged = format!("{header}.{forged_payload}.{tag}");
        assert_eq!(verify(&secret(), &forged), Err(JwtError::BadSignature));

        let mut near = tag.to_owned();
        let last = near.pop().expect("tag is not empty");
        near.push(if last == 'A' { 'B' } else { 'A' });
        assert_eq!(verify(&secret(), &format!("{header}.{payload}.{near}")), Err(JwtError::BadSignature));
        // Another secret is another signature.
        let other = JwtSecret::from_secret("a-different-secret-of-decent-length").expect("valid");
        assert_eq!(verify(&other, &token), Err(JwtError::BadSignature));
    }

    /// The algorithm is pinned. `alg: none` and an RSA header are refused before any
    /// key material is used, which is what kills both classic forgeries.
    #[test]
    fn any_algorithm_other_than_hs256_is_refused() {
        let payload = URL_SAFE_NO_PAD.encode(br#"{"userId":"u1"}"#);
        for alg in ["RS256", "HS512", "EdDSA", "PS256", "ES256"] {
            let header = URL_SAFE_NO_PAD.encode(format!(r#"{{"alg":"{alg}","typ":"JWT"}}"#));
            // A non-empty signature segment, so the refusal is the algorithm and not
            // the token's shape.
            let forged = format!("{header}.{payload}.c2lnbmF0dXJl");
            assert_eq!(
                verify(&secret(), &forged),
                Err(JwtError::UnsupportedAlgorithm(alg.to_owned())),
                "{alg}"
            );
        }
        // `alg: none` carries no signature at all, so it fails as malformed — the
        // same refusal by a shorter route.
        let none_header = URL_SAFE_NO_PAD.encode(br#"{"alg":"none","typ":"JWT"}"#);
        assert_eq!(
            verify(&secret(), &format!("{none_header}.{payload}.")),
            Err(JwtError::Malformed)
        );
        // And with a junk signature it is the algorithm that is refused.
        assert_eq!(
            verify(&secret(), &format!("{none_header}.{payload}.c2ln")),
            Err(JwtError::UnsupportedAlgorithm("none".to_owned()))
        );
    }

    /// Structure is checked, not assumed: two segments, four segments, empty
    /// segments and non-base64 all fail as malformed.
    #[test]
    fn a_token_that_is_not_three_segments_is_malformed() {
        for bad in ["", "a", "a.b", "a.b.c.d", "..", "not base64!.x.y"] {
            assert_eq!(verify(&secret(), bad), Err(JwtError::Malformed), "{bad:?}");
        }
    }
}
