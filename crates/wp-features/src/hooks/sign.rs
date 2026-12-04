//! The signature: HMAC-SHA256 over the **raw body**, in `sha256=<hex>`.
//!
//! Ported from the `deliver` half of `services/webhooks.ts`. Four facts a receiver depends on,
//! and each has been got wrong by somebody:
//!
//! - **HMAC-SHA256, not SHA-256 of `secret + body`.** The latter is length-extendable, so a
//!   captured body plus its signature lets an attacker append anything.
//! - **Over the exact bytes sent.** Not over a re-serialisation: a receiver that verifies
//!   against its own `JSON.stringify` of the parsed body gets a different string the moment
//!   key order or whitespace differs, and the signature fails for a reason that looks like a
//!   wrong secret. [`sign_body`] therefore takes the same `&str` the HTTP client is given.
//! - **`sha256=` prefixed**, so a future algorithm can be introduced without guessing which
//!   one a given header used.
//! - **Absent when the webhook has no secret.** A signature computed from an empty key would
//!   verify against an empty key, which is worse than no signature: it looks authenticated.
//!
//! The comparison a receiver performs is their business; this module only signs. Nothing here
//! is a secret check, so there is no constant-time comparison to get wrong.

use hmac::{Hmac, Mac};
use sha2::Sha256;

use crate::hooks::WebhookEventType;

/// The header carrying the signature.
pub const SIGNATURE_HEADER: &str = "X-Waypoint-Signature";

/// The header carrying the event type.
pub const EVENT_HEADER: &str = "X-Waypoint-Event";

/// The `User-Agent` a receiver can filter on.
pub const USER_AGENT: &str = "Waypoint-Webhooks/1.0";

/// The prefix that names the algorithm.
pub const SIGNATURE_PREFIX: &str = "sha256=";

/// Sign a body with a secret: `sha256=<lowercase hex of HMAC-SHA256(secret, body)>`.
///
/// HMAC accepts a key of any length, so there is no error arm; a caller that reaches here
/// with an empty secret is a bug in the caller, and [`signing_headers`] is the guard.
pub fn sign_body(secret: &str, body: &str) -> String {
    let mut mac = Hmac::<Sha256>::new_from_slice(secret.as_bytes())
        .expect("HMAC accepts a key of any length");
    mac.update(body.as_bytes());
    let mut hex = String::with_capacity(SIGNATURE_PREFIX.len() + 64);
    hex.push_str(SIGNATURE_PREFIX);
    for byte in mac.finalize().into_bytes() {
        use std::fmt::Write as _;
        let _ = write!(hex, "{byte:02x}");
    }
    hex
}

/// The headers one delivery carries, before the signature is added.
///
/// Note what is **absent** when there is no secret: no signature header at all. An HMAC over an
/// empty key verifies against an empty key, which looks authenticated and is not.
pub fn signing_headers(_secret: Option<&str>, kind: WebhookEventType) -> Vec<(String, String)> {
    vec![
        ("Content-Type".to_owned(), "application/json".to_owned()),
        ("User-Agent".to_owned(), USER_AGENT.to_owned()),
        (EVENT_HEADER.to_owned(), kind.as_str().to_owned()),
    ]
}

/// The two headers plus the signature, in one place, so the body signed is the body sent.
pub fn signed_headers(
    secret: Option<&str>,
    kind: WebhookEventType,
    body: &str,
) -> Vec<(String, String)> {
    let mut headers = signing_headers(secret, kind);
    if let Some(secret) = secret.filter(|value| !value.is_empty()) {
        headers.push((SIGNATURE_HEADER.to_owned(), sign_body(secret, body)));
    }
    headers
}

#[cfg(test)]
mod tests {
    use super::*;

    /// **The invariant.** The signature is HMAC-SHA256 over the exact bytes, checked against
    /// the published test vector for that construction, and two bodies that differ only in
    /// trailing whitespace sign differently.
    #[test]
    fn the_signature_is_hmac_sha256_over_the_exact_bytes() {
        assert_eq!(
            sign_body("key", "The quick brown fox jumps over the lazy dog"),
            "sha256=f7bc83f430538424b13298e6aa6fb143ef4d59a14946175997479dbc2d1a3cd8"
        );
        // One byte changes the signature: the raw body is what is signed.
        let body = r#"{"type":"request.failed","data":{"reason":"x"}}"#;
        assert_ne!(sign_body("key", body), sign_body("key", &format!("{body}\n")));
        assert_ne!(sign_body("key", body), sign_body("key2", body));
        // The prefix names the algorithm, so a future one can be added unambiguously.
        assert!(sign_body("key", "x").starts_with(SIGNATURE_PREFIX));
    }

    /// A webhook with no secret carries no signature header: an HMAC over an empty key
    /// verifies against an empty key, which looks authenticated and is not.
    #[test]
    fn no_secret_means_no_signature_header() {
        let headers = signed_headers(None, WebhookEventType::RequestFailed, "{}");
        assert!(!headers.iter().any(|(name, _)| name == SIGNATURE_HEADER));
        let headers = signed_headers(Some(""), WebhookEventType::RequestFailed, "{}");
        assert!(!headers.iter().any(|(name, _)| name == SIGNATURE_HEADER));

        let headers = signed_headers(Some("s3cr3t"), WebhookEventType::BudgetThreshold, "{}");
        let signature = headers
            .iter()
            .find(|(name, _)| name == SIGNATURE_HEADER)
            .map(|(_, value)| value.clone())
            .expect("a signature");
        assert_eq!(signature, sign_body("s3cr3t", "{}"));
        // The event header matches the row spelling, and the user agent is stable.
        assert!(headers
            .iter()
            .any(|(name, value)| name == EVENT_HEADER && value == "budget.threshold"));
        assert!(headers
            .iter()
            .any(|(name, value)| name == "User-Agent" && value == USER_AGENT));
    }
}
