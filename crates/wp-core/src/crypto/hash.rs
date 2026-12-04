//! Digests: SHA-256 for gateway-key lookups, bcrypt for passwords, and the
//! constant-time comparison both paths need.
//!
//! Ported from `packages/utils/src/encryption.ts`'s hashing neighbours and the
//! two facts `AGENTS.md` records about them.
//!
//! ## Why SHA-256 for a gateway key
//!
//! `GatewayKey.keyHash` is **SHA-256 hex** (`AGENTS.md` §3: "the schema comment
//! still says bcrypt"). A gateway key is a 32-byte random string presented on
//! every request, so the hash is a lookup index, not a password: it must be fast
//! and it must be deterministic. bcrypt here would cost ~250ms per request and
//! could not be used in a `where` clause at all.
//!
//! ## Why the comparison is constant-time
//!
//! The digest is compared against a value the caller supplied. A `==` on
//! `String` exits at the first differing byte, which leaks how long a correct
//! prefix is and lets an attacker recover a digest one byte at a time. Same for
//! the legacy prefix comparison in the rotation path. [`constant_time_eq`] is
//! the fix, and it is used by every caller in the workspace rather than
//! remembered per site.

use crate::error::GatewayError;
use sha2::{Digest, Sha256};
use subtle::ConstantTimeEq;

/// The bcrypt work factor for password hashes.
///
/// **12, and the number is load-bearing twice.**
///
/// 1. It is what makes login ordering matter: `AGENTS.md` §7 puts the captcha
///    **before** the password check precisely because verifying a password at
///    cost 12 spends real CPU, so a password-first order lets anyone burn server
///    time on unverified requests. Lowering this constant would silently make
///    that ordering less important, which is why it is named here with the
///    reason attached instead of being a literal at the call site.
/// 2. It is the configured factor, not a floor: `bcrypt` embeds the cost in the
///    hash it produces (`$2b$12$…`), so raising this value does **not** rehash
///    existing rows and does not lock anyone out. [`password_cost`] reads the
///    embedded value so a login path can decide to rehash
///    (`AGENTS.md` §7: a password change does not revoke sessions, and a cost
///    change must not invalidate them either).
pub const BCRYPT_COST: u32 = 12;

/// The most bytes a password may occupy: **71, not 72**.
///
/// bcrypt itself reads at most 72 bytes *including* the NUL terminator the
/// implementation appends, so a 72-byte password is silently cut to 71 and a
/// 73-byte one is cut to 72 — either way two different passwords that share the
/// prefix would authenticate each other. bcrypt's own `non_truncating` variant
/// returns `Truncation` exactly at 72 input bytes, and [`hash_password`] refuses
/// there instead of truncating. `validators::new_password` caps at the same width,
/// so the truncation can never happen on a path this workspace owns.
pub const MAX_PASSWORD_BYTES: usize = 71;

/// SHA-256 of `input` as lowercase hex — the `keyHash` / `key` column format.
pub fn sha256_hex(input: &str) -> String {
    sha256_hex_bytes(input.as_bytes())
}

/// SHA-256 of `input` as lowercase hex, for callers that already hold bytes.
pub fn sha256_hex_bytes(input: &[u8]) -> String {
    let digest = Sha256::digest(input);
    let mut out = String::with_capacity(digest.len() * 2);
    for byte in digest {
        use std::fmt::Write as _;
        // Writing into a String cannot fail, and `{:02x}` is the exact two-digit
        // lowercase form Postgres and the TS version both store.
        let _ = write!(out, "{byte:02x}");
    }
    out
}

/// Compare two byte strings without leaking where they first differ.
///
/// Length is compared up front and is **not** secret: a hash is always 32 bytes
/// and a digest always 64 characters, so a different length is a different kind
/// of value, not a partial guess.
pub fn constant_time_eq(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    a.ct_eq(b).into()
}

/// [`constant_time_eq`] over strings, e.g. a digest against a stored column.
pub fn constant_time_eq_str(a: &str, b: &str) -> bool {
    constant_time_eq(a.as_bytes(), b.as_bytes())
}

/// Hash a password at [`BCRYPT_COST`].
///
/// Uses bcrypt's `non_truncating` variant: it returns
/// `BcryptError::Truncation` instead of hashing the first 72 bytes, so the
/// refusal happens here and not silently. Verifying stays on the truncating
/// [`verify_password`], because rows written by the TS backend were hashed by a
/// library that truncated and must keep working.
pub fn hash_password(plain: &str) -> Result<String, GatewayError> {
    match bcrypt::non_truncating_hash(plain, BCRYPT_COST) {
        Ok(hash) => Ok(hash),
        Err(bcrypt::BcryptError::Truncation(_)) => Err(GatewayError::validation(
            "password",
            "must be at most 71 bytes, the width bcrypt reads with its terminator",
        )),
        // The bcrypt error text can quote the hash; it never quotes the
        // password, but it is not worth the risk of forwarding either.
        Err(_) => Err(GatewayError::internal("password hashing failed")),
    }
}

/// Verify `plain` against a stored bcrypt hash.
///
/// bcrypt does the comparison itself, in constant time, over the cost embedded in
/// `hash` — so a hash written at a lower cost still verifies after
/// [`BCRYPT_COST`] is raised.
pub fn verify_password(plain: &str, hash: &str) -> bool {
    bcrypt::verify(plain, hash).unwrap_or(false)
}

/// The cost embedded in a bcrypt hash, or `None` when `hash` is not one.
///
/// A caller uses this to decide "verified, but the stored cost is below
/// [`BCRYPT_COST`], so rehash on this login" without a schema change.
pub fn password_cost(hash: &str) -> Option<u32> {
    let mut parts = hash.split('$');
    // "", "2b", "12", "<salt+digest>"
    let version = parts.nth(1)?;
    if !matches!(version, "2a" | "2b" | "2y") {
        return None;
    }
    parts.next()?.parse().ok()
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The digest is a lookup key: the same input must always produce the same
    /// 64 lowercase hex characters, or a rotated key stops matching its row.
    /// Vectors from FIPS 180-4, so a wrong hash fails here rather than in
    /// production as "every gateway key is invalid".
    #[test]
    fn a_digest_is_lowercase_hex_sha256() {
        assert_eq!(
            sha256_hex(""),
            "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"
        );
        assert_eq!(
            sha256_hex("abc"),
            "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
        );
        assert!(sha256_hex("waypoint")
            .chars()
            .all(|c| c.is_ascii_digit() || ('a'..='f').contains(&c)));
    }

    /// A comparison that exits early leaks the length of a correct prefix. The
    /// behavioural half of that claim is testable: any single-byte difference,
    /// and any length difference, is a rejection — there is no input for which a
    /// near-miss is accepted.
    #[test]
    fn constant_time_compare_accepts_only_an_exact_match() {
        assert!(constant_time_eq(b"abc", b"abc"));
        assert!(constant_time_eq_str(&sha256_hex("key"), &sha256_hex("key")));
        assert!(!constant_time_eq(b"abc", b"abd"));
        assert!(!constant_time_eq(b"abc", b"ab"));
        assert!(!constant_time_eq(b"", b"a"));
        let (left, right) = (sha256_hex("one"), sha256_hex("two"));
        // Same length, one nibble apart: the case a prefix comparison accepts.
        let mut flipped = right.clone().into_bytes();
        flipped[0] = left.as_bytes()[0];
        assert!(!constant_time_eq_str(
            &left,
            &String::from_utf8(flipped).unwrap()
        ));
    }

    /// The configured work factor must actually reach bcrypt, and must be
    /// readable back out of the hash. A constant that is not applied is the
    /// "control with no reader" bug class this project keeps finding.
    #[test]
    fn the_configured_bcrypt_cost_is_the_one_in_the_hash() {
        let hash = hash_password("correct horse battery").expect("hash");
        assert_eq!(BCRYPT_COST, 12);
        assert!(hash.starts_with("$2b$12$"), "cost not applied: {hash}");
        assert_eq!(password_cost(&hash), Some(BCRYPT_COST));
        assert!(verify_password("correct horse battery", &hash));
        assert!(!verify_password("Correct horse battery", &hash));
        assert!(!verify_password("", &hash));
        assert_eq!(password_cost("not a hash"), None);
    }

    /// Raising [`BCRYPT_COST`] must not lock anyone out: the cost lives inside
    /// each hash, so a row written at a cheaper factor still verifies and the
    /// login path rehashes it. Without this, changing the constant would look
    /// like a mass password reset.
    #[test]
    fn a_hash_at_a_cheaper_cost_still_verifies_so_raising_the_bar_is_safe() {
        let old = bcrypt::hash("hunter2hunter2", 4).expect("hash");
        assert_eq!(password_cost(&old), Some(4));
        assert!(verify_password("hunter2hunter2", &old));
    }

    /// bcrypt read width, terminator included. Refusing a longer password keeps
    /// two distinct long passwords from authenticating each other, which silent
    /// truncation would allow. The boundary is 71: 72 bytes needs 73 with the NUL.
    #[test]
    fn a_password_longer_than_bcrypt_reads_is_refused_not_truncated() {
        let long = "a".repeat(MAX_PASSWORD_BYTES + 1);
        let err = hash_password(&long).expect_err("must refuse");
        assert_eq!(err.code(), "VALIDATION_ERROR");
        assert_eq!(err.status(), 400);
        // The last accepted width is accepted, so the boundary is the width itself
        // and not one below it.
        assert!(hash_password(&"a".repeat(MAX_PASSWORD_BYTES)).is_ok());
    }
}
