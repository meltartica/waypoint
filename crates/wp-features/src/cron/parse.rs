//! One cron field parsed into the set of values it matches.
//!
//! Ported from `parseField` in `services/cron.ts`, with one deliberate correction: the TS
//! mapped a day-of-week of `7` to `0` **before** checking `from > to`, so `5-7`
//! (Friday–Sunday) was rejected as an inverted range. Here the range is expanded first and
//! each value is mapped, so `5-7` is Friday, Saturday and Sunday while `0` and `7` are both
//! Sunday — which is the whole point of accepting both spellings.
//!
//! Everything else is the documented grammar and nothing more:
//!
//! - `*` is every value;
//! - `a-b` a range, `a-b/n` a stepped range, `*/n` every nth value;
//! - `a,b,c` a list of any of those;
//! - **names are rejected.** `jan`/`mon` used to work in some cron implementations and not
//!   others, so an expression copied out of a random web page either works everywhere or
//!   fails loudly here.
//!
//! A field that fails returns `None` so the caller can name the field that was wrong: a
//! partially valid parse would silently schedule the wrong time, which is worse than a
//! refusal.

use std::collections::BTreeSet;

/// The five field names, in order, for error messages.
pub const FIELD_NAMES: [&str; 5] = ["minute", "hour", "day of month", "month", "day of week"];

/// The valid range of each field, as the *values* a set may contain.
pub const FIELD_RANGES: [(u8, u8); 5] = [(0, 59), (0, 23), (1, 31), (1, 12), (0, 6)];

/// The largest value each field may be **written** with. Day-of-week is the exception:
/// `7` is Sunday, and is accepted as input before being stored as `0`.
pub const FIELD_INPUT_MAX: [u8; 5] = [59, 23, 31, 12, 7];

/// The index of the day-of-week field, which has the two spellings for Sunday.
pub const DAY_OF_WEEK: usize = 4;

/// Parse one field into the values it matches, or `None` when it is malformed.
pub fn parse_field(raw: &str, index: usize) -> Option<BTreeSet<u8>> {
    let (min, _) = FIELD_RANGES[index];
    let input_max = FIELD_INPUT_MAX[index];
    let mut out = BTreeSet::new();

    for part in raw.split(',') {
        if part.is_empty() {
            return None;
        }
        // Split the step off first: `*/5` and `1-30/2` both end in `/n`.
        let (body, step) = match part.split_once('/') {
            None => (part, 1u8),
            Some((body, step_text)) => {
                if step_text.is_empty() || !step_text.bytes().all(|b| b.is_ascii_digit()) {
                    return None;
                }
                let step: u8 = step_text.parse().ok()?;
                if step < 1 {
                    return None;
                }
                (body, step)
            }
        };

        let (from, to) = match body {
            "*" => (min, input_max),
            _ if body.contains('-') => {
                let (from, to) = body.split_once('-')?;
                (number(from)?, number(to)?)
            }
            // A bare number with a step runs to the end of the field; without one it is a
            // single value.
            _ => {
                let value = number(body)?;
                (value, if part.contains('/') { input_max } else { value })
            }
        };

        if from < min || from > input_max || to < min || to > input_max || from > to {
            return None;
        }
        let mut value = from;
        while value <= to {
            out.insert(if index == DAY_OF_WEEK && value == 7 { 0 } else { value });
            value = value.checked_add(step)?;
        }
    }

    (!out.is_empty()).then_some(out)
}

/// A decimal number in a field, rejecting signs, spaces and names.
fn number(raw: &str) -> Option<u8> {
    if raw.is_empty() || !raw.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    raw.parse().ok()
}

/// True when the field was written exactly as `*`, which the day rules care about.
pub fn is_wildcard(raw: &str) -> bool {
    raw.trim() == "*"
}

#[cfg(test)]
mod tests {
    use super::*;

    fn values(raw: &str, index: usize) -> Vec<u8> {
        parse_field(raw, index).expect("a valid field").into_iter().collect()
    }

    /// **The invariant, part one.** The five shapes: a value, a range, a stepped range,
    /// every-nth, and a list that mixes them.
    #[test]
    fn the_five_shapes_parse_to_the_values_they_name() {
        assert_eq!(values("30", 0), vec![30]);
        assert_eq!(values("10-12", 0), vec![10, 11, 12]);
        assert_eq!(values("0-10/5", 0), vec![0, 5, 10]);
        assert_eq!(values("*/15", 0), vec![0, 15, 30, 45]);
        assert_eq!(values("1,5,9-11", 0), vec![1, 5, 9, 10, 11]);
        // A bare number with a step runs to the end of the field.
        assert_eq!(values("55/2", 0), vec![55, 57, 59]);
    }

    /// **The invariant, part two.** Day-of-week accepts `0` or `7` for Sunday, including a
    /// range that ends at `7`.
    #[test]
    fn day_of_week_accepts_zero_and_seven_for_sunday() {
        assert_eq!(values("0", DAY_OF_WEEK), vec![0]);
        assert_eq!(values("7", DAY_OF_WEEK), vec![0]);
        assert_eq!(values("5-7", DAY_OF_WEEK), vec![0, 5, 6]);
        assert_eq!(values("1-5", DAY_OF_WEEK), vec![1, 2, 3, 4, 5]);
        // Sunday is not in the weekday set.
        assert!(!values("1-5", DAY_OF_WEEK).contains(&0));
    }

    /// **The invariant, part three.** Month and day names are rejected, and so is every
    /// other malformed shape: a field that is not understood must not half-work.
    #[test]
    fn names_and_malformed_fields_are_rejected() {
        assert_eq!(parse_field("jan", 3), None);
        assert_eq!(parse_field("mon", DAY_OF_WEEK), None);
        assert_eq!(parse_field("1-", 0), None);
        assert_eq!(parse_field("-1", 0), None);
        assert_eq!(parse_field("1,,2", 0), None);
        assert_eq!(parse_field("*/0", 0), None);
        assert_eq!(parse_field("*/x", 0), None);
        assert_eq!(parse_field("60", 0), None);
        assert_eq!(parse_field("0", 2), None, "day of month starts at 1");
        assert_eq!(parse_field("13", 3), None);
        assert_eq!(parse_field("8", DAY_OF_WEEK), None);
        assert_eq!(parse_field("10-5", 0), None);
        assert_eq!(parse_field("", 0), None);
    }

    /// Wildcard detection is exact: a stepped field is not a wildcard for the day rules.
    #[test]
    fn wildcard_detection_is_exact() {
        assert!(is_wildcard("*"));
        assert!(!is_wildcard("*/2"));
        assert!(!is_wildcard("1"));
    }
}
