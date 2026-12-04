//! PKCE, used even though this is a confidential client.
//!
//! Ported from the `codeVerifier`/`codeChallenge` pair in
//! `apps/api/src/services/oidc.ts`; the reasoning is `AGENTS.md` §7's: "Auth-code +
//! **PKCE even on a confidential client** (this gateway commonly sits behind a proxy
//! that logs URLs)".
//!
//! ## What PKCE buys when there is already a client secret
//!
//! A server-side client holds a secret, so an intercepted authorization `code` cannot
//! be exchanged by an attacker who does not have it. PKCE closes the remaining window
//! — the one where both travel through something that logs URLs, which is what a
//! reverse proxy in front of a self-hosted gateway does by default. The verifier never
//! leaves the server, and [`crate::oidc::flow`] stores it in the state row rather than
//! in the browser, so possessing the code is not enough.
//!
//! ## `S256`, never `plain`
//!
//! `plain` sends the verifier itself in the authorization request, which defeats the
//! point. The challenge is the SHA-256 digest, base64url without padding, and the
//! verifier is 32 random bytes — inside the 43-128 characters RFC 7636 allows.

use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine as _;
use rand::RngCore;
use sha2::{Digest, Sha256};

/// How many random bytes a verifier holds. 32 → 43 characters, the RFC's floor.
pub const VERIFIER_BYTES: usize = 32;

/// A fresh verifier, base64url without padding.
#[must_use]
pub fn new_verifier() -> String {
    let mut bytes = [0u8; VERIFIER_BYTES];
    rand::thread_rng().fill_bytes(&mut bytes);
    URL_SAFE_NO_PAD.encode(bytes)
}

/// The `S256` challenge for a verifier.
#[must_use]
pub fn code_challenge(verifier: &str) -> String {
    URL_SAFE_NO_PAD.encode(Sha256::digest(verifier.as_bytes()))
}

/// The single method this crate ever sends.
pub const CHALLENGE_METHOD: &str = "S256";

#[cfg(test)]
mod tests {
    use super::*;

    /// The challenge must be the digest, not the verifier, and must match the RFC's
    /// own test vector — a wrong challenge is only visible as "invalid_grant" from the
    /// provider, which reads like a bad client secret.
    #[test]
    fn the_challenge_is_the_sha256_of_the_verifier() {
        let verifier = "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk";
        assert_eq!(
            code_challenge(verifier),
            "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM"
        );
        assert_eq!(CHALLENGE_METHOD, "S256");
    }

    /// A fresh verifier is valid per the RFC and unpredictable: two calls must not
    /// produce the same value, or one flow's verifier would work for the next.
    #[test]
    fn a_fresh_verifier_is_long_enough_unpadded_and_unique() {
        let first = new_verifier();
        let second = new_verifier();
        assert_eq!(first.len(), 43, "{first}");
        assert!((43..=128).contains(&first.len()));
        assert!(!first.contains('='));
        assert!(first.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_'));
        assert_ne!(first, second);
        assert_ne!(code_challenge(&first), code_challenge(&second));
    }
}
