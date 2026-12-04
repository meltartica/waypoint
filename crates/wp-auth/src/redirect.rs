//! Sanitising a post-login redirect target.
//!
//! Ported from `sanitiseRedirect` in `apps/api/src/services/oidc.ts` (and required
//! by `AGENTS.md` §7: "`sanitiseRedirect` accepts only a local path (`/...`, not
//! `//...`)").
//!
//! ## Why this is a security function, not a formality
//!
//! The value arrives in the query string of `/auth/oidc/start` and is echoed back
//! as a `Location` after a successful SSO login — that is, immediately after the
//! user has typed their identity-provider password. An absolute URL here turns the
//! gateway into an open redirector that lands the visitor on a look-alike login
//! page at the exact moment they expect to be returned to the application. The
//! state row stores the validated value, so the callback cannot be handed a fresh
//! one.
//!
//! ## The three ways a value looks local and is not
//!
//! - `//evil.test` is **protocol-relative**: every browser reads it as
//!   `https://evil.test`.
//! - `/\evil.test` is the same thing with a backslash, which browsers normalise to
//!   `/` before parsing. The TypeScript version checked only for `//` and let this
//!   through, so it is refused here.
//! - `/%0a%0dLocation:https://evil.test` needs the *decoded* newline to become a
//!   header injection, and a C0 control character can never appear in a path a
//!   browser would navigate to, so any control character rejects the value.

/// Where a login lands when no usable destination was supplied.
pub const DEFAULT_REDIRECT: &str = "/console";

/// The longest destination kept, in bytes. The TypeScript sliced at 500.
pub const MAX_REDIRECT_BYTES: usize = 500;

/// A destination that is a path on this origin, or `None`.
///
/// `None` is not an error: the caller substitutes [`DEFAULT_REDIRECT`], because a
/// login that succeeded must not fail over the shape of a query parameter.
#[must_use]
pub fn sanitise_redirect(value: Option<&str>) -> Option<String> {
    let trimmed = value?.trim();
    if trimmed.is_empty() || !trimmed.starts_with('/') {
        return None;
    }
    // `//host` is protocol-relative and `/\host` is the same thing after a
    // browser's backslash normalisation.
    if trimmed.starts_with("//") || trimmed.contains('\\') {
        return None;
    }
    if trimmed.chars().any(char::is_control) {
        return None;
    }
    // A `#` fragment is harmless and a `?` query is normal; neither can leave the
    // origin. Only the length is trimmed, and on a char boundary so a multi-byte
    // path cannot be cut in half.
    if trimmed.len() > MAX_REDIRECT_BYTES {
        let mut end = MAX_REDIRECT_BYTES;
        while end > 0 && !trimmed.is_char_boundary(end) {
            end -= 1;
        }
        return Some(trimmed[..end].to_owned());
    }
    Some(trimmed.to_owned())
}

/// The validated destination, or [`DEFAULT_REDIRECT`].
#[must_use]
pub fn redirect_or_default(value: Option<&str>) -> String {
    sanitise_redirect(value).unwrap_or_else(|| DEFAULT_REDIRECT.to_owned())
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The invariant, spelled out: a local path is kept and the three
    /// off-site spellings a browser accepts are refused.
    ///
    /// `/\evil.com` is the one the TypeScript missed, and it is the reason this
    /// function exists in Rust at all rather than being trusted to a prefix check.
    #[test]
    fn a_redirect_target_is_a_local_path_and_never_a_protocol_relative_one() {
        assert_eq!(sanitise_redirect(Some("/x")).as_deref(), Some("/x"));
        assert_eq!(sanitise_redirect(Some("/console/keys")).as_deref(), Some("/console/keys"));
        assert_eq!(sanitise_redirect(Some(" /console?tab=2 ")).as_deref(), Some("/console?tab=2"));

        assert_eq!(sanitise_redirect(Some("//evil.com")), None);
        assert_eq!(sanitise_redirect(Some("https://evil.com")), None);
        assert_eq!(sanitise_redirect(Some("/\\evil.com")), None);
        assert_eq!(sanitise_redirect(Some("\\\\evil.com")), None);
    }

    /// Anything that is not a path is nothing at all, and the caller falls back
    /// rather than failing the login it just completed.
    #[test]
    fn a_missing_or_odd_destination_degrades_to_the_default() {
        for absent in [None, Some(""), Some("   "), Some("console"), Some("javascript:alert(1)")] {
            assert_eq!(sanitise_redirect(absent), None, "{absent:?}");
            assert_eq!(redirect_or_default(absent), DEFAULT_REDIRECT);
        }
    }

    /// The length cap must not cut a character in half: a truncated `%` escape or
    /// a broken UTF-8 sequence would put invalid bytes in a `Location` header.
    #[test]
    fn the_length_cap_lands_on_a_character_boundary() {
        let long = format!("/{}", "é".repeat(400));
        let kept = sanitise_redirect(Some(&long)).expect("a long path is still a path");
        assert!(kept.len() <= MAX_REDIRECT_BYTES);
        assert!(kept.starts_with('/'));
        // Valid UTF-8 and no partial character.
        assert!(std::str::from_utf8(kept.as_bytes()).is_ok());
        assert_eq!(kept, kept.trim());
    }

    /// A control character is a header-injection attempt, not a path.
    ///
    /// A **trailing** one is trimmed away with the rest of the surrounding
    /// whitespace, and what is left is still a local path, so that case degrades
    /// safely rather than becoming an error.
    #[test]
    fn a_control_character_rejects_the_value() {
        assert_eq!(sanitise_redirect(Some("/a\nLocation: https://evil.test")), None);
        assert_eq!(sanitise_redirect(Some("/a\tb")), None);
        assert_eq!(sanitise_redirect(Some("/a\u{0}b")), None);
        assert_eq!(sanitise_redirect(Some("/console\r\n")).as_deref(), Some("/console"));
    }
}
