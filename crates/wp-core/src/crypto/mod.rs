//! Cryptography: the AES-256-GCM envelope for stored personal text, and the
//! digests everything else compares.
//!
//! Ported from `apps/api/src/services/personal-crypto.ts` (the envelope) and the
//! hashing rules in `AGENTS.md` §3 and §7 (SHA-256 hex for gateway keys, bcrypt
//! cost 12 for passwords, constant-time comparison for both).
//!
//! ## The one rule that matters here
//!
//! **A value that cannot be authenticated must not be used.** Every function in
//! this module returns a `Result` or an `Option`, never a partial plaintext, and
//! [`PersonalCrypto::open_safe`] is the only way to turn a failure into a value —
//! and it yields `None`, which a caller cannot mistake for text.

pub mod aes;
pub mod hash;

pub use aes::{
    key_fingerprint, PersonalCrypto, ENVELOPE_PREFIX, IV_BYTES, MIN_PASSPHRASE_BYTES, TAG_BYTES,
};
pub use hash::{
    constant_time_eq, constant_time_eq_str, hash_password, password_cost, sha256_hex,
    sha256_hex_bytes, verify_password, BCRYPT_COST, MAX_PASSWORD_BYTES,
};
