//! The sandbox's numeric limits, in one place, with the clamp spelled out.
//!
//! These numbers are the contract between three pieces of code that never meet: the
//! tool definition the model reads, this crate's request body, and `runner.py` inside
//! the container. They were previously spread across a TS module, a compose file and
//! a Python file, and every one of them is a boundary somebody will eventually pass a
//! value through:
//!
//! | Limit | Value | Why this one |
//! |---|---:|---|
//! | code | 128 KB | a real script, with room for a pasted table, and small enough that the container's paste never becomes a payload |
//! | body | 160 KB | 128 KB of code plus JSON escaping, and no larger |
//! | timeout | 0.5–30 s, default 10 s | below half a second is not a run; above 30 s the container kills it anyway |
//! | stdout/stderr | 16 KB each | a runaway `print` loop must not become the model's context |
//! | fetch timeout | **35 s** | deliberately longer than the container's 30 s ceiling, so the caller is not the one that gives up first |
//!
//! ## Why the fetch timeout is longer, not equal
//!
//! If both were 30 s the client would time out at the same moment the container's own
//! deadline fires, and the race would decide whether the model sees "your script was
//! killed at the deadline" or "the sandbox is unreachable". Five seconds of slack
//! makes the container's answer the one that always arrives — and the difference
//! matters, because one is a result the model can act on and the other is an outage.
//!
//! ## Clamp, do not reject
//!
//! A model that asks for `timeoutMs: 50000` gets 30 s rather than an error: the value
//! came from a model guessing, not from an operator setting a policy, and failing the
//! call teaches it nothing. The clamp is reported through the run result, which says
//! how long it actually ran.

/// The largest script accepted, in bytes.
pub const MAX_CODE_BYTES: usize = 128 * 1024;

/// The largest request body accepted, in bytes.
pub const MAX_BODY_BYTES: usize = 160 * 1024;

/// The shortest run worth starting, in milliseconds.
pub const MIN_TIMEOUT_MS: u64 = 500;

/// The container's own ceiling, in milliseconds.
pub const MAX_TIMEOUT_MS: u64 = 30_000;

/// What a model gets when it says nothing about the budget.
pub const DEFAULT_TIMEOUT_MS: u64 = 10_000;

/// How much of stdout (and of stderr, separately) is kept.
pub const MAX_OUTPUT_BYTES: usize = 16 * 1024;

/// The API-side fetch deadline. See the module docs for why it exceeds
/// [`MAX_TIMEOUT_MS`].
pub const FETCH_TIMEOUT_MS: u64 = 35_000;

/// The relationship the two constants must keep, checked at compile time rather than in a test:
/// a test can be deleted, a `const` assertion cannot fail silently.
const _: () = assert!(FETCH_TIMEOUT_MS > MAX_TIMEOUT_MS);

/// The wall-clock budget to send, clamped into `[MIN, MAX]` with the documented
/// default for "unspecified".
pub fn clamp_timeout(requested: Option<u64>) -> u64 {
    match requested {
        None => DEFAULT_TIMEOUT_MS,
        Some(ms) => ms.clamp(MIN_TIMEOUT_MS, MAX_TIMEOUT_MS),
    }
}

/// True when the script is over the limit and must be refused rather than run.
pub fn code_too_large(code: &str) -> bool {
    code.len() > MAX_CODE_BYTES
}

/// True when a serialized body fits the container's accepted size.
pub fn body_fits(body: &str) -> bool {
    body.len() <= MAX_BODY_BYTES
}

/// Truncate an output stream at [`MAX_OUTPUT_BYTES`], on a character boundary.
///
/// Returns the text and whether anything was dropped. Character-boundary truncation
/// is not pedantry: slicing a UTF-8 string mid-sequence panics, and a model printing
/// an emoji at exactly 16 KB would take the gateway down with a `print`.
pub fn truncate_output(text: &str) -> (String, bool) {
    if text.len() <= MAX_OUTPUT_BYTES {
        return (text.to_owned(), false);
    }
    let mut cut = MAX_OUTPUT_BYTES;
    while cut > 0 && !text.is_char_boundary(cut) {
        cut -= 1;
    }
    (text[..cut].to_owned(), true)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// **The invariant.** The clamp's four edges: below the floor, the floor itself,
    /// the ceiling, and "unspecified" which is the documented default.
    #[test]
    fn the_timeout_clamps_at_half_a_second_and_thirty_seconds() {
        assert_eq!(clamp_timeout(None), DEFAULT_TIMEOUT_MS);
        assert_eq!(clamp_timeout(Some(0)), MIN_TIMEOUT_MS);
        assert_eq!(clamp_timeout(Some(499)), MIN_TIMEOUT_MS);
        assert_eq!(clamp_timeout(Some(MIN_TIMEOUT_MS)), MIN_TIMEOUT_MS);
        assert_eq!(clamp_timeout(Some(5_000)), 5_000);
        assert_eq!(clamp_timeout(Some(MAX_TIMEOUT_MS)), MAX_TIMEOUT_MS);
        assert_eq!(clamp_timeout(Some(30_001)), MAX_TIMEOUT_MS);
        assert_eq!(clamp_timeout(Some(u64::MAX)), MAX_TIMEOUT_MS);
    }

    /// The fetch deadline is deliberately longer than the container's ceiling, or the
    /// client races the container and reports an outage instead of a killed script.
    #[test]
    fn the_fetch_deadline_exceeds_the_containers_own_ceiling() {
        assert_eq!(FETCH_TIMEOUT_MS, 35_000);
        assert_eq!(MAX_TIMEOUT_MS, 30_000);
    }

    /// The size limits are inclusive at their stated value and refuse one byte past.
    #[test]
    fn the_code_and_body_limits_are_inclusive() {
        assert!(!code_too_large(&"x".repeat(MAX_CODE_BYTES)));
        assert!(code_too_large(&"x".repeat(MAX_CODE_BYTES + 1)));
        assert!(body_fits(&"x".repeat(MAX_BODY_BYTES)));
        assert!(!body_fits(&"x".repeat(MAX_BODY_BYTES + 1)));
    }

    /// Output is capped per stream, and truncation never splits a character.
    #[test]
    fn output_is_capped_per_stream_on_a_character_boundary() {
        let (kept, cut) = truncate_output(&"a".repeat(100));
        assert_eq!(kept.len(), 100);
        assert!(!cut);

        let (kept, cut) = truncate_output(&"y".repeat(MAX_OUTPUT_BYTES + 10));
        assert_eq!(kept.len(), MAX_OUTPUT_BYTES);
        assert!(cut);

        // Two-byte characters, ending exactly one byte into a boundary.
        let text = "é".repeat(MAX_OUTPUT_BYTES / 2 + 1);
        let (kept, cut) = truncate_output(&text);
        assert!(cut);
        assert!(kept.len() <= MAX_OUTPUT_BYTES);
        assert!(kept.chars().all(|c| c == 'é'));
    }
}
