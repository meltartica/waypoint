//! Value rules for request fields.
//!
//! Ported from `packages/utils/src/validators.ts`. The zod schemas there described
//! **shapes** (`login`, `register`, `chatRequest`, `createAccount`,
//! `providerId`): which fields exist, and which are optional. In Rust the shape is
//! a struct in `wp-types`, and a missing or extra field is a compile error or a
//! serde rejection — so what is left to port is the set of **value** rules, one
//! function per rule, which is what this module holds.
//!
//! That split is the one place this port deliberately reorganises rather than
//! translates: keeping five zod-equivalent object validators would mean validating
//! a `ChatRequest` twice, once by `serde` and once by hand, and the second check is
//! the one that drifts.
//!
//! ## One error shape
//!
//! Every rule returns [`GatewayError::Validation`], which carries the **field name
//! and the rule** and never the value — the same redaction rule as `error.rs` and
//! `redact.rs`. A 400 that echoes the submitted password into the response and the
//! access log is a leak, not a helpful message.

use crate::crypto::hash::MAX_PASSWORD_BYTES;
use crate::error::GatewayError;

/// Minimum password length. Kept at the TS value: eight characters is the floor
/// the product chose, and raising it here would reject existing passwords at
/// login rather than at registration.
pub const PASSWORD_MIN_CHARS: usize = 8;

/// The longest email accepted. RFC 5321's practical limit.
pub const EMAIL_MAX_BYTES: usize = 254;

/// A required string that is not blank.
pub fn non_empty(field: &'static str, value: &str) -> Result<(), GatewayError> {
    if value.trim().is_empty() {
        return Err(GatewayError::validation(field, "must not be empty"));
    }
    Ok(())
}

/// An email address.
///
/// This is a **shape** check, not a deliverability check: zod's `.email()` was a
/// regular expression and this is its faithful equivalent (one `@`, a local part
/// with no edge dots, a dotted domain, and a TLD of at least two letters). The
/// only authority on whether an address exists is sending to it.
pub fn email(value: &str) -> Result<(), GatewayError> {
    const RULE: &str = "must be an email address";
    let invalid = || GatewayError::validation("email", RULE);

    if value.len() > EMAIL_MAX_BYTES || value.chars().any(char::is_whitespace) {
        return Err(invalid());
    }
    let mut parts = value.split('@');
    let local = parts.next().unwrap_or_default();
    let domain = parts.next().ok_or_else(invalid)?;
    if parts.next().is_some() {
        return Err(invalid());
    }
    if local.is_empty()
        || local.starts_with('.')
        || local.ends_with('.')
        || local.contains("..")
        || domain.is_empty()
        || domain.starts_with('.')
        || domain.ends_with('.')
        || domain.contains("..")
    {
        return Err(invalid());
    }
    let (_, tld) = domain.rsplit_once('.').ok_or_else(invalid)?;
    if tld.len() < 2 || !tld.chars().all(|c| c.is_ascii_alphabetic()) {
        return Err(invalid());
    }
    Ok(())
}

/// A password offered at **login**: only the minimum applies.
///
/// Login must not apply the registration ceiling, or a policy change would lock
/// out an account whose password was already accepted.
pub fn password(value: &str) -> Result<(), GatewayError> {
    if value.chars().count() < PASSWORD_MIN_CHARS {
        return Err(GatewayError::validation(
            "password",
            "must be at least 8 characters",
        ));
    }
    Ok(())
}

/// A password being **set**: the minimum, and the bcrypt read width.
///
/// The TS schema allowed up to 128 characters. That ceiling is replaced by
/// [`MAX_PASSWORD_BYTES`] (71) because bcrypt reads at most 72 bytes including the
/// NUL terminator it appends, and silently ignores the rest: a 100-character
/// password and the same 71-character prefix would authenticate each other.
/// Refusing is the only honest answer, and `hash_password` refuses the same input
/// for the same reason. The error names the width, so a client can shorten.
pub fn new_password(value: &str) -> Result<(), GatewayError> {
    password(value)?;
    if value.len() > MAX_PASSWORD_BYTES {
        return Err(GatewayError::validation(
            "password",
            "must be at most 71 bytes, the width bcrypt reads with its terminator",
        ));
    }
    Ok(())
}

/// A positive integer, e.g. `max_tokens`.
pub fn positive_int(field: &'static str, value: i64) -> Result<(), GatewayError> {
    if value <= 0 {
        return Err(GatewayError::validation(
            field,
            "must be a positive integer",
        ));
    }
    Ok(())
}

/// A sampling temperature: `0.0 …= 2.0`.
pub fn temperature(value: f64) -> Result<(), GatewayError> {
    if !value.is_finite() || !(0.0..=2.0).contains(&value) {
        return Err(GatewayError::validation(
            "temperature",
            "must be between 0 and 2",
        ));
    }
    Ok(())
}

/// A nucleus-sampling bound: `0.0 …= 1.0`.
pub fn top_p(value: f64) -> Result<(), GatewayError> {
    if !value.is_finite() || !(0.0..=1.0).contains(&value) {
        return Err(GatewayError::validation("top_p", "must be between 0 and 1"));
    }
    Ok(())
}

/// An absolute HTTP(S) URL, for a provider endpoint.
///
/// Only `http` and `https` are accepted: a `javascript:` or `file:` value in an
/// endpoint field would be handed to the HTTP client, and "it will fail later" is
/// not a validation strategy.
pub fn http_url(field: &'static str, value: &str) -> Result<(), GatewayError> {
    const RULE: &str = "must be an absolute http(s) URL";
    let rest = value
        .strip_prefix("https://")
        .or_else(|| value.strip_prefix("http://"))
        .ok_or_else(|| GatewayError::validation(field, RULE))?;
    let host = rest.split(['/', '?', '#']).next().unwrap_or_default();
    if host.is_empty()
        || value.chars().any(char::is_whitespace)
        || host.starts_with(':')
        || host.ends_with(':')
    {
        return Err(GatewayError::validation(field, RULE));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The rule must accept what people actually type and reject what is
    /// obviously not an address, because a 400 here is the only feedback a client
    /// gets before a login fails for a different reason.
    #[test]
    fn an_email_needs_a_local_part_a_dotted_domain_and_a_tld() {
        for ok in ["a@b.co", "first.last+tag@sub.example.org"] {
            assert!(email(ok).is_ok(), "{ok} should be accepted");
        }
        for bad in [
            "no-at-sign",
            "a@b",
            "a@@b.co",
            "a@.co",
            "a@b..co",
            ".a@b.co",
            "a.@b.co",
            "a b@c.co",
            "a@b.c",
            "a@b.co1",
        ] {
            let err = email(bad).expect_err(bad);
            assert_eq!(err.code(), "VALIDATION_ERROR");
            assert_eq!(err.status(), 400);
            // The message names the field, never the value.
            assert!(!format!("{err}").contains(bad));
        }
    }

    /// Password width: eight is the floor and 72 **bytes** is the real ceiling,
    /// so a password bcrypt would truncate is refused instead of accepted and
    /// then half-ignored.
    #[test]
    fn a_password_is_long_enough_and_no_longer_than_bcrypt_reads() {
        assert!(password("1234567").is_err());
        assert!(password("12345678").is_ok());
        assert!(new_password("12345678").is_ok());
        assert!(new_password(&"a".repeat(MAX_PASSWORD_BYTES)).is_ok());
        let err = new_password(&"a".repeat(MAX_PASSWORD_BYTES + 1)).expect_err("too long");
        assert_eq!(err.code(), "VALIDATION_ERROR");
        // A multi-byte password is measured in bytes, which is what bcrypt reads.
        assert!(new_password(&"é".repeat(40)).is_err());
    }

    /// Numeric bounds come from the provider's accepted ranges. A value outside
    /// them is rejected at the edge rather than forwarded to be rejected upstream.
    #[test]
    fn numeric_rules_reject_out_of_range_values() {
        assert!(temperature(0.0).is_ok());
        assert!(temperature(2.0).is_ok());
        assert!(temperature(2.01).is_err());
        assert!(temperature(f64::NAN).is_err());
        assert!(top_p(1.0).is_ok());
        assert!(top_p(1.1).is_err());
        assert!(positive_int("max_tokens", 0).is_err());
        assert!(positive_int("max_tokens", 1).is_ok());
    }

    /// An endpoint must be absolute HTTP(S): a relative path or a `file:` URL is
    /// not something the HTTP client can be handed safely.
    #[test]
    fn an_endpoint_must_be_an_absolute_http_url() {
        for ok in ["https://api.example.com/v1", "http://host:8080"] {
            assert!(http_url("endpoint", ok).is_ok(), "{ok}");
        }
        for bad in [
            "api.example.com",
            "/v1",
            "file:///etc/passwd",
            "ftp://x/y",
            "http://",
        ] {
            assert!(http_url("endpoint", bad).is_err(), "{bad}");
        }
        assert!(non_empty("provider", "openai").is_ok());
        assert!(non_empty("provider", "   ").is_err());
    }
}
