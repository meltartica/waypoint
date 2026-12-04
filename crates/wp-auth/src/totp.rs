//! Time-based one-time passwords, implemented here rather than pulled in.
//!
//! Ported from `apps/api/src/services/totp.ts` with its comments intact, because
//! they are the reason each line is what it is.
//!
//! RFC 6238 is about forty lines once base32 is available, and the algorithm is
//! frozen: there is no version of it to keep up with, so a dependency would buy
//! another supply-chain surface and nothing else. What it MUST get right, because a
//! mistake here fails open or locks people out:
//!
//! - **HMAC-SHA1 over the counter, not the time.** The counter is
//!   `floor(unix / 30)`, big-endian 64-bit. Hashing the timestamp is the classic
//!   error and produces codes no authenticator app will ever match.
//! - **Dynamic truncation**: the low four bits of the last byte index the digest,
//!   four bytes are read there, and the sign bit is masked off.
//! - **A constant-time comparison with no early exit.** A one-time password is
//!   short and online, but an early return still makes the loop's duration depend on
//!   *where* in the window a code was found, and it costs a `|=` to remove.
//! - **A ±1 step window.** Phones and servers drift; without it a code is rejected
//!   in the last seconds of its step for no reason the user can see.
//! - **Unpadded base32.** The `otpauth://` URI is read by apps that compare the
//!   secret character for character, and a trailing `=` in a query parameter
//!   round-trips through enough URL handling to be a real source of "invalid secret".

use hmac::{Hmac, Mac};
use rand::RngCore;
use sha1::Sha1;

/// RFC 4648 base32, uppercase. What every authenticator app emits.
pub const ALPHABET: &[u8; 32] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

/// How long one code is valid.
pub const STEP_SECONDS: u64 = 30;

/// How many steps either side of "now" are accepted.
pub const DEFAULT_WINDOW: i64 = 1;

/// A fresh secret's length: 160 bits, what RFC 4226 recommends for HMAC-SHA1.
pub const SECRET_BYTES: usize = 20;

/// Six digits, which is what an authenticator displays.
pub const CODE_DIGITS: u32 = 6;

/// The alphabet a written-down recovery code uses.
///
/// Excludes `O`, `0`, `I`, `1` and `L`: a code that is misread once is a code the
/// user believes is broken, and a typo is indistinguishable from a spent code.
pub const BACKUP_ALPHABET: &[u8; 31] = b"ABCDEFGHJKMNPQRSTUVWXYZ23456789";

/// Encode bytes as **unpadded** base32.
#[must_use]
pub fn base32_encode(bytes: &[u8]) -> String {
    let mut out = String::with_capacity(bytes.len().div_ceil(5) * 8);
    let (mut bits, mut value) = (0u32, 0u32);
    for byte in bytes {
        value = (value << 8) | u32::from(*byte);
        bits += 8;
        while bits >= 5 {
            out.push(char::from(ALPHABET[((value >> (bits - 5)) & 31) as usize]));
            bits -= 5;
        }
    }
    if bits > 0 {
        out.push(char::from(ALPHABET[((value << (5 - bits)) & 31) as usize]));
    }
    out
}

/// Decode base32, or `None` when it is not base32 at all.
///
/// Lenient about what a human introduces when copying a secret by hand — case,
/// spaces, hyphens, a trailing `=` — and strict about everything else, because a
/// secret that decodes to the wrong bytes produces codes that are simply always
/// wrong, and the user cannot tell that from a clock problem.
#[must_use]
pub fn base32_decode(input: &str) -> Option<Vec<u8>> {
    let cleaned: Vec<u8> = input
        .bytes()
        .filter(|b| !b.is_ascii_whitespace() && *b != b'-')
        .take_while(|b| *b != b'=')
        .map(|b| b.to_ascii_uppercase())
        .collect();
    if cleaned.is_empty() {
        return None;
    }
    let (mut bits, mut value, mut out) = (0u32, 0u32, Vec::with_capacity(cleaned.len() * 5 / 8));
    for byte in cleaned {
        let index = ALPHABET.iter().position(|a| *a == byte)?;
        value = (value << 5) | index as u32;
        bits += 5;
        if bits >= 8 {
            out.push(((value >> (bits - 8)) & 0xff) as u8);
            bits -= 8;
        }
    }
    Some(out)
}

/// A fresh secret, base32 encoded.
#[must_use]
pub fn generate_secret(bytes: usize) -> String {
    let mut raw = vec![0u8; bytes];
    rand::thread_rng().fill_bytes(&mut raw);
    base32_encode(&raw)
}

/// The code for one specific counter value.
///
/// Exported because the RFC's own test vectors name counters, not wall-clock times.
#[must_use]
pub fn code_for_counter(secret: &[u8], counter: u64) -> String {
    let mut mac = Hmac::<Sha1>::new_from_slice(secret).expect("HMAC accepts a key of any length");
    mac.update(&counter.to_be_bytes());
    let digest = mac.finalize().into_bytes();
    let offset = usize::from(digest[digest.len() - 1] & 0x0f);
    let binary = (u32::from(digest[offset] & 0x7f) << 24)
        | (u32::from(digest[offset + 1]) << 16)
        | (u32::from(digest[offset + 2]) << 8)
        | u32::from(digest[offset + 3]);
    format!("{:06}", binary % 10u32.pow(CODE_DIGITS))
}

/// The counter a moment in time belongs to.
#[must_use]
pub fn counter_at(epoch_ms: i64) -> u64 {
    let seconds = epoch_ms.div_euclid(1000).max(0) as u64;
    seconds / STEP_SECONDS
}

/// The code a base32 secret produces right now.
#[must_use]
pub fn current_code(secret_base32: &str, epoch_ms: i64) -> Option<String> {
    base32_decode(secret_base32).map(|secret| code_for_counter(&secret, counter_at(epoch_ms)))
}

/// Strip the spaces a user reads off their phone in groups of three.
#[must_use]
pub fn normalise_code(code: &str) -> String {
    code.chars().filter(|c| !c.is_whitespace()).collect()
}

/// How many window offsets were compared, and whether any of them matched.
///
/// `compared` exists so "no early exit" is testable rather than asserted in a
/// comment: a loop that returned on its first hit would report fewer comparisons
/// exactly when the code was found early in the window.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct WindowScan {
    /// The number of candidate codes compared. Always `2 * window + 1`.
    pub compared: u8,
    /// Whether any candidate matched the submitted code.
    pub matched: bool,
}

/// Compare a submitted code against every step in `±window`, without exiting early.
#[must_use]
pub fn scan_window(secret: &[u8], submitted: &str, counter: u64, window: i64) -> WindowScan {
    let mut scan = WindowScan { compared: 0, matched: false };
    for offset in -window..=window {
        let step = counter as i64 + offset;
        // A step before the epoch has no code; it is still counted as compared so
        // the loop shape is constant.
        let candidate = if step < 0 {
            String::new()
        } else {
            code_for_counter(secret, step as u64)
        };
        scan.compared += 1;
        if wp_core::constant_time_eq(candidate.as_bytes(), submitted.as_bytes()) {
            scan.matched = true;
        }
    }
    scan
}

/// Verify a submitted code against a base32 secret, within [`DEFAULT_WINDOW`].
///
/// Every failure shape — a malformed secret, a wrong length, a non-numeric code —
/// answers `false` rather than an error, because the call site has exactly one thing
/// to tell the user and a stack of branches would all be worded the same.
#[must_use]
pub fn verify_code(secret_base32: &str, code: &str, epoch_ms: i64) -> bool {
    verify_code_with_window(secret_base32, code, epoch_ms, DEFAULT_WINDOW)
}

/// [`verify_code`] with an explicit window, for a caller that widens it deliberately.
#[must_use]
pub fn verify_code_with_window(secret_base32: &str, code: &str, epoch_ms: i64, window: i64) -> bool {
    let Some(secret) = base32_decode(secret_base32) else {
        return false;
    };
    let submitted = normalise_code(code);
    if submitted.len() != CODE_DIGITS as usize || !submitted.bytes().all(|b| b.is_ascii_digit()) {
        return false;
    }
    scan_window(&secret, &submitted, counter_at(epoch_ms), window).matched
}

/// The URI an authenticator app consumes.
///
/// The label is `Issuer:account` and the issuer appears **twice** on purpose: as a
/// path prefix (what the spec asks for and older apps read) and as the `issuer`
/// parameter (what newer apps read). The secret is not encoded beyond what a query
/// value needs — base32 is already `[A-Z2-7]`.
#[must_use]
pub fn otpauth_url(secret_base32: &str, account: &str, issuer: &str) -> String {
    let label = percent_encode(&format!("{issuer}:{account}"));
    format!(
        "otpauth://totp/{label}?secret={secret_base32}&issuer={}",
        percent_encode(issuer)
    )
}

/// Ten single-use recovery codes, in the form a person will write down.
#[must_use]
pub fn generate_backup_codes(count: usize) -> Vec<String> {
    let mut codes = Vec::with_capacity(count);
    for _ in 0..count {
        let mut raw = [0u8; 10];
        rand::thread_rng().fill_bytes(&mut raw);
        let width = BACKUP_ALPHABET.len() as u8;
        let body: String = raw
            .iter()
            .map(|byte| char::from(BACKUP_ALPHABET[usize::from(byte % width)]))
            .collect();
        codes.push(format!("{}-{}", &body[..5], &body[5..]));
    }
    codes
}

/// A recovery code with the separators a human adds removed and upper-cased.
#[must_use]
pub fn normalise_backup_code(code: &str) -> String {
    code.chars()
        .filter(|c| !c.is_whitespace() && *c != '-')
        .flat_map(char::to_uppercase)
        .collect()
}

/// Compare two recovery codes without leaking which character was wrong.
///
/// `second-factor.ts` compared with `===` and said why (a ten-character code
/// compared against a local array is far below the noise of the request). This is
/// the constant-time version from `totp.ts` instead: it costs nothing and there is
/// no reason for the two implementations to disagree.
#[must_use]
pub fn backup_code_matches(stored: &str, submitted: &str) -> bool {
    let a = normalise_backup_code(stored);
    let b = normalise_backup_code(submitted);
    !a.is_empty() && wp_core::constant_time_eq(a.as_bytes(), b.as_bytes())
}

/// Percent-encode one query value.
fn percent_encode(value: &str) -> String {
    let mut out = String::with_capacity(value.len());
    for byte in value.bytes() {
        match byte {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => {
                out.push(char::from(byte))
            }
            _ => out.push_str(&format!("%{byte:02X}")),
        }
    }
    out
}

#[cfg(test)]
mod tests;
