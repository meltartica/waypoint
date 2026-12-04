//! AES-256-GCM for the person-shaped tables, in the `v1:<iv>:<tag>:<data>`
//! envelope.
//!
//! Ported from `apps/api/src/services/personal-crypto.ts`, doc comments included,
//! because they are the specification.
//!
//! ## What this protects, and what it does not
//!
//! It protects the text people write about themselves — instructions, memories,
//! knowledge entries, answer bodies, skill documents — from a **database dump, a
//! backup, a replica, or an operator with a SQL prompt**. It deliberately does not
//! protect the running API process: that process holds the key because it has to
//! decrypt in order to build a prompt. That is the whole trade of server-side
//! encryption, and it is why the key comes from the environment rather than from
//! the database — a dump containing both the rows and the key is not encrypted at
//! all.
//!
//! ## Why GCM and not CBC
//!
//! GCM authenticates as well as encrypts, so a **tampered row fails to decrypt**
//! instead of returning plausible garbage. That matters here more than anywhere
//! else in the system: the decrypted text is fed to a model *as instructions*, so
//! an attacker who can write one byte to one column would otherwise be writing a
//! prompt injection that looks like the user's own note.
//!
//! ## One envelope, one parser
//!
//! `packages/utils/src/encryption.ts` used a second, unversioned format
//! (`base64(iv‖tag‖ciphertext)` with a key padded from `ENCRYPTION_KEY`). It is
//! deliberately **not** ported: two parsers for the same column is how a "which
//! format is this row" bug becomes permanent. Anything still in that form is a
//! migration, not a second decrypt path — and `decryptSafe`'s job is exactly to
//! make such a row read as absent rather than to guess.

use std::fmt;

use aes_gcm::aead::{Aead, KeyInit};
use aes_gcm::{Aes256Gcm, Key, Nonce};
use base64::engine::general_purpose::STANDARD;
use base64::Engine as _;
use rand::rngs::OsRng;
use rand::RngCore;
use sha2::{Digest, Sha256};
use std::sync::OnceLock;

use crate::crypto::hash::sha256_hex_bytes;
use crate::error::{CipherFault, GatewayError};

/// Marks the envelope, so a future scheme can be told apart from this one.
pub const ENVELOPE_PREFIX: &str = "v1";

/// 12 bytes is the GCM-recommended nonce length; longer weakens the proof.
pub const IV_BYTES: usize = 12;

/// GCM authentication tag length.
pub const TAG_BYTES: usize = 16;

/// A passphrase shorter than this is treated as a placeholder, not a secret.
pub const MIN_PASSPHRASE_BYTES: usize = 16;

/// The instance key, or the absence of one.
///
/// Cheap to clone-free-share: build one per process ([`PersonalCrypto::shared`])
/// rather than per request.
pub struct PersonalCrypto {
    key: Option<Key<Aes256Gcm>>,
}

impl fmt::Debug for PersonalCrypto {
    /// Never prints the key. A `#[derive(Debug)]` here would put the raw key in
    /// any log line that formatted a struct holding this value.
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("PersonalCrypto")
            .field("configured", &self.key.is_some())
            .finish()
    }
}

/// The process-wide instance, created on first use from the environment.
static SHARED: OnceLock<Result<PersonalCrypto, GatewayError>> = OnceLock::new();

impl PersonalCrypto {
    /// An instance with no key: every write refuses, nothing falls back.
    pub const fn unconfigured() -> Self {
        Self { key: None }
    }

    /// Read the key from `PERSONALIZATION_KEY`, then `ENCRYPTION_KEY`.
    ///
    /// `Ok(unconfigured())` when neither is set — that is a *state*, and the
    /// caller decides (a write refuses with 503). A **too short** value is an
    /// error, caught here rather than at the first request, because a
    /// misconfigured key that only fails when someone saves a memory is a bug
    /// nobody finds until it matters.
    pub fn from_env() -> Result<Self, GatewayError> {
        let raw = std::env::var("PERSONALIZATION_KEY")
            .ok()
            .or_else(|| std::env::var("ENCRYPTION_KEY").ok());
        match raw.map(|value| value.trim().to_owned()) {
            Some(secret) if !secret.is_empty() => Self::from_secret(&secret),
            _ => Ok(Self::unconfigured()),
        }
    }

    /// The shared instance, created once. The error is cloneable so a caller can
    /// map it to a status without holding the `OnceLock`.
    pub fn shared() -> Result<&'static Self, GatewayError> {
        SHARED
            .get_or_init(Self::from_env)
            .as_ref()
            .map_err(Clone::clone)
    }

    /// Build from key material, which may be 64 hex characters, base64 of 32
    /// bytes, or a passphrase of at least [`MIN_PASSPHRASE_BYTES`] (stretched
    /// through SHA-256).
    pub fn from_secret(raw: &str) -> Result<Self, GatewayError> {
        Ok(Self {
            key: Some(parse_key(raw)?),
        })
    }

    /// Whether encryption is configured.
    ///
    /// Routes use this to **refuse a write** rather than storing personal text in
    /// the clear. Failing closed is the point: the alternative silently downgrades
    /// every row written before someone notices the missing variable.
    pub fn is_available(&self) -> bool {
        self.key.is_some()
    }

    /// Encrypt one value into the `v1:` envelope.
    pub fn seal(&self, plaintext: &str) -> Result<String, GatewayError> {
        let key = self.key.ok_or(GatewayError::EncryptionUnavailable)?;
        let cipher = Aes256Gcm::new(&key);
        let mut iv = [0u8; IV_BYTES];
        OsRng.fill_bytes(&mut iv);
        let sealed = cipher
            .encrypt(Nonce::from_slice(&iv), plaintext.as_bytes())
            .map_err(|_| GatewayError::internal("AES-256-GCM seal failed"))?;
        // `aes-gcm` appends the tag; the envelope keeps them separate so the
        // format matches rows written by the TS backend.
        let (data, tag) = sealed.split_at(sealed.len() - TAG_BYTES);
        Ok(format!(
            "{ENVELOPE_PREFIX}:{}:{}:{}",
            STANDARD.encode(iv),
            STANDARD.encode(tag),
            STANDARD.encode(data)
        ))
    }

    /// Encrypt a nullable value, or pass `None` through.
    ///
    /// **An empty string is stored as `None`**: "not set" and "set to nothing"
    /// should not be two different rows that render identically.
    pub fn seal_optional(&self, plain: Option<&str>) -> Result<Option<String>, GatewayError> {
        match plain {
            None | Some("") => Ok(None),
            Some(text) => self.seal(text).map(Some),
        }
    }

    /// Decrypt one stored value.
    ///
    /// A row that cannot be decrypted is an **error**, never an empty string: a
    /// missing custom instruction is indistinguishable from one that was never
    /// set, and silently dropping what someone wrote is the worse failure.
    pub fn open(&self, stored: &str) -> Result<String, GatewayError> {
        let key = self.key.ok_or(GatewayError::EncryptionUnavailable)?;
        let mut parts = split_envelope(stored)?;
        // The aead API takes ciphertext‖tag, which is what the two parts encode.
        parts.data.extend_from_slice(&parts.tag);
        let plain = Aes256Gcm::new(&key)
            .decrypt(Nonce::from_slice(&parts.iv), parts.data.as_ref())
            .map_err(|_| GatewayError::invalid_ciphertext(CipherFault::Authentication))?;
        String::from_utf8(plain).map_err(|_| GatewayError::invalid_ciphertext(CipherFault::Utf8))
    }

    /// Decrypt-or-`None`, for read paths that must not fail a whole list on one
    /// row. This is `decryptSafe` in the TS source; a corrupt row reads as absent
    /// and the list still renders.
    pub fn open_safe(&self, stored: &str) -> Option<String> {
        self.open(stored).ok()
    }
}

/// The three decoded parts of an envelope, in the order that makes the
/// ciphertext‖tag concatenation explicit.
struct EnvelopeParts {
    iv: Vec<u8>,
    tag: Vec<u8>,
    data: Vec<u8>,
}

/// Split and decode the four envelope parts.
fn split_envelope(stored: &str) -> Result<EnvelopeParts, GatewayError> {
    let parts: Vec<&str> = stored.split(':').collect();
    if parts.len() != 4 || parts[0] != ENVELOPE_PREFIX {
        return Err(GatewayError::invalid_ciphertext(CipherFault::Envelope));
    }
    let decode = |part: &str| {
        STANDARD
            .decode(part)
            .map_err(|_| GatewayError::invalid_ciphertext(CipherFault::Encoding))
    };
    let iv = decode(parts[1])?;
    let tag = decode(parts[2])?;
    let data = decode(parts[3])?;
    if iv.len() != IV_BYTES || tag.len() != TAG_BYTES {
        return Err(GatewayError::invalid_ciphertext(CipherFault::Encoding));
    }
    Ok(EnvelopeParts { iv, tag, data })
}

/// One hex nibble, or `None`.
fn hex_nibble(byte: u8) -> Option<u8> {
    match byte {
        b'0'..=b'9' => Some(byte - b'0'),
        b'a'..=b'f' => Some(byte - b'a' + 10),
        b'A'..=b'F' => Some(byte - b'A' + 10),
        _ => None,
    }
}

/// Decode base64 that may be unpadded (the TS source used a lenient decoder).
fn decode_lenient_base64(raw: &str) -> Option<Vec<u8>> {
    let unpadded = raw.trim_end_matches('=');
    let mut padded = String::with_capacity(unpadded.len() + 3);
    padded.push_str(unpadded);
    while padded.len() % 4 != 0 {
        padded.push('=');
    }
    STANDARD.decode(padded).ok()
}

/// Turn key material into a 32-byte key, or say why it cannot be one.
fn parse_key(raw: &str) -> Result<Key<Aes256Gcm>, GatewayError> {
    let too_short = || {
        GatewayError::invalid_key(
            "key is too short to be a secret; use 32 random bytes as hex (openssl rand -hex 32)",
        )
    };

    if raw.len() == 64 && raw.bytes().all(|b| hex_nibble(b).is_some()) {
        let mut bytes = [0u8; 32];
        let bad_hex = || GatewayError::invalid_key("key is not valid hexadecimal");
        for (index, byte) in bytes.iter_mut().enumerate() {
            let high = hex_nibble(raw.as_bytes()[index * 2]).ok_or_else(bad_hex)?;
            let low = hex_nibble(raw.as_bytes()[index * 2 + 1]).ok_or_else(bad_hex)?;
            *byte = high * 16 + low;
        }
        return Ok(*Key::<Aes256Gcm>::from_slice(&bytes));
    }

    let base64_shaped = (43..=44).contains(&raw.len())
        && raw
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'+' || b == b'/' || b == b'=');
    if base64_shaped {
        if let Some(bytes) = decode_lenient_base64(raw) {
            if bytes.len() == 32 {
                return Ok(*Key::<Aes256Gcm>::from_slice(&bytes));
            }
        }
    }

    if raw.len() < MIN_PASSPHRASE_BYTES {
        return Err(too_short());
    }
    // Not a KDF in the "slow, salted, per-user" sense: there is one key for the
    // whole instance and no way to rotate it per row. The check is only that the
    // input is long enough to be deliberate rather than a forgotten placeholder.
    let digest = Sha256::digest(raw.as_bytes());
    Ok(*Key::<Aes256Gcm>::from_slice(&digest))
}

/// A short digest of the **derived key**, for an operator comparing two
/// deployments without printing either secret. Two spellings of the same 32
/// bytes (hex and base64) fingerprint identically, which is what makes it usable
/// as an identity check.
pub fn key_fingerprint(raw: &str) -> Result<String, GatewayError> {
    let key = parse_key(raw)?;
    Ok(sha256_hex_bytes(key.as_slice())[..16].to_owned())
}

#[cfg(test)]
mod tests;
