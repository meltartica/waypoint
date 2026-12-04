//! Five-field cron arithmetic for scheduled tasks.
//!
//! Ported from `services/cron.ts`. Written rather than pulled from a package because the
//! scheduler needs exactly two things from an expression — **is this valid** and **what is
//! the next time after T** — and a dependency that also brings a timer engine, a job store
//! and a timezone database is three things this does not use.
//!
//! Fields are `minute hour day-of-month month day-of-week`, in the **instance's** local
//! time. There is no per-task timezone: a task created in the dashboard runs in the
//! operator's timezone because that is the only one the instance has, and a per-task
//! timezone would silently change every existing task's meaning the first time it was set.
//!
//! ## The rules, all with a test
//!
//! - `*`, `a-b`, `a-b/n`, `*/n`, `a,b,c` (`cron::parse`).
//! - Day-of-week accepts `0` **or** `7` for Sunday (`cron::parse`).
//! - Month and day **names are rejected** (`cron::parse`).
//! - Day-of-month and day-of-week are an **OR** when both are restricted (`cron::next`).
//! - The search starts at the **next whole minute**, so a 09:00 task created at 09:00:30
//!   runs tomorrow (`cron::next`).
//!
//! ## What the dashboard shows
//!
//! [`describe_cron`] names the shapes people actually write — an exact time, an interval,
//! the "every weekday" form — and falls back to echoing the expression. Echoing is honest;
//! a confident wrong sentence is not.

use std::collections::BTreeSet;

use chrono::NaiveDateTime;

pub mod next;
pub mod parse;

pub use next::next_after;
pub use parse::{parse_field, FIELD_INPUT_MAX, FIELD_NAMES, FIELD_RANGES};

/// A parsed expression: the values of each field, and which fields were `*`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ParsedCron {
    /// For each of the five fields, the set of matching values.
    pub values: [BTreeSet<u8>; 5],
    /// True when the field was written as `*`, which the two day rules care about.
    pub wildcard: [bool; 5],
}

impl ParsedCron {
    /// The matching values of a field, by index.
    pub fn field(&self, index: usize) -> &BTreeSet<u8> {
        &self.values[index]
    }
}

/// Parse a whole expression. `None` when it is not five valid fields.
pub fn parse_cron(expression: &str) -> Option<ParsedCron> {
    let parts: Vec<&str> = expression.split_whitespace().collect();
    if parts.len() != 5 {
        return None;
    }
    let mut values = [const { BTreeSet::new() }; 5];
    let mut wildcard = [false; 5];
    for (index, part) in parts.iter().enumerate() {
        values[index] = parse_field(part, index)?;
        wildcard[index] = parse::is_wildcard(part);
    }
    Some(ParsedCron { values, wildcard })
}

/// The next time strictly after `from` that matches, or `None` for an invalid expression.
pub fn next_cron_time(expression: &str, from: NaiveDateTime) -> Option<NaiveDateTime> {
    next_after(&parse_cron(expression)?, from)
}

/// A message naming the field that is wrong, or `None` when the expression is valid.
///
/// The sentence names the field and the value, because "invalid schedule" to someone who
/// typed `0 9 1 *` is a puzzle: the useful part is that there is no fifth field.
pub fn cron_error(expression: &str) -> Option<String> {
    let parts: Vec<&str> = expression.split_whitespace().collect();
    if parts.len() != 5 {
        return Some(
            "A schedule needs five fields: minute, hour, day of month, month, day of week."
                .to_owned(),
        );
    }
    for (index, part) in parts.iter().enumerate() {
        if parse_field(part, index).is_none() {
            return Some(format!(
                "The {} field \"{part}\" is not a valid cron field.",
                FIELD_NAMES[index]
            ));
        }
    }
    None
}

/// A human-readable description of the shapes worth naming.
pub fn describe_cron(expression: &str) -> String {
    let Some(_) = parse_cron(expression) else {
        return "Not a valid schedule.".to_owned();
    };
    let parts: Vec<&str> = expression.split_whitespace().collect();
    let (minute, hour) = (parts[0], parts[1]);
    let tail = parts[2..].join(" ");
    let numeric = |text: &str| text.bytes().all(|b| b.is_ascii_digit()) && !text.is_empty();

    if numeric(minute) && numeric(hour) {
        let time = clock(hour, minute);
        if tail == "* * *" || (tail.starts_with("* * ") && numeric(&tail[4..])) {
            return format!("Every day at {time}");
        }
        if tail == "* * 1-5" {
            return format!("Every weekday at {time}");
        }
    }
    if let Some(step) = minute.strip_prefix("*/") {
        if hour == "*" && tail == "* * *" && numeric(step) {
            return format!("Every {step} minutes");
        }
    }
    format!("On the schedule {}", expression.trim())
}

/// `9:00 AM`, from an hour and a minute field.
fn clock(hour: &str, minute: &str) -> String {
    let hour: u32 = hour.parse().unwrap_or(0);
    let minute: u32 = minute.parse().unwrap_or(0);
    let suffix = if hour < 12 { "AM" } else { "PM" };
    let display = if hour % 12 == 0 { 12 } else { hour % 12 };
    format!("{display}:{minute:02} {suffix}")
}

#[cfg(test)]
mod tests {
    use super::*;
    use chrono::NaiveDate;

    fn at(day: u32, hour: u32, minute: u32, second: u32) -> NaiveDateTime {
        NaiveDate::from_ymd_opt(2026, 3, day)
            .unwrap()
            .and_hms_opt(hour, minute, second)
            .unwrap()
    }

    /// **The invariant.** Five fields exactly, and the day-of-week field accepts 0 or 7.
    #[test]
    fn an_expression_needs_five_fields_and_both_sunday_spellings() {
        assert!(parse_cron("0 9 * * *").is_some());
        assert!(parse_cron("0 9 1 * 0").is_some());
        assert!(parse_cron("0 9 1 * 7").is_some());
        assert!(parse_cron("0 9 * *").is_none());
        assert!(parse_cron("0 9 * * * *").is_none());
        assert!(parse_cron("").is_none());
        let parsed = parse_cron("0 9 1 * 7").unwrap();
        assert!(parsed.field(4).contains(&0), "7 is stored as Sunday");
        assert!(!parsed.wildcard[2] && !parsed.wildcard[4], "both day fields are restricted");
    }

    /// **The invariant.** Month and day names are rejected with a sentence naming the field.
    #[test]
    fn month_and_day_names_are_rejected_by_name() {
        let error = cron_error("0 9 * jan *").expect("a name is not a field");
        assert!(error.contains("month field \"jan\""), "{error}");
        let error = cron_error("0 9 * * mon").expect("a name is not a field");
        assert!(error.contains("day of week field \"mon\""), "{error}");
        assert!(cron_error("0 9 1 *").unwrap().contains("five fields"));
        assert_eq!(cron_error("*/15 * * * *"), None);
    }

    /// **The invariant.** `0 9 1 * 1` is the 1st OR any Monday, and the search starts at the
    /// next whole minute so a 09:00 task created at 09:00:30 runs tomorrow.
    #[test]
    fn the_day_fields_are_an_or_and_the_next_run_is_tomorrow_when_just_missed() {
        // 2026-03-01 is a Sunday, 2026-03-02 a Monday.
        assert_eq!(
            next_cron_time("0 9 1 * 1", at(1, 10, 0, 0)),
            Some(at(2, 9, 0, 0)),
            "the Monday, not the 1st of April"
        );
        assert_eq!(
            next_cron_time("0 9 * * *", at(2, 9, 0, 30)),
            Some(at(3, 9, 0, 0)),
            "created at 09:00:30, so tomorrow"
        );
        assert_eq!(next_cron_time("0 9 * * *", at(2, 8, 59, 30)), Some(at(2, 9, 0, 0)));
        assert_eq!(next_cron_time("nonsense", at(2, 9, 0, 0)), None);
    }

    /// The described shapes are the ones people write, and anything else echoes the
    /// expression rather than guessing.
    #[test]
    fn the_described_shapes_are_the_common_ones() {
        assert_eq!(describe_cron("0 9 * * *"), "Every day at 9:00 AM");
        assert_eq!(describe_cron("30 18 * * 1-5"), "Every weekday at 6:30 PM");
        assert_eq!(describe_cron("15 0 * * 3"), "Every day at 12:15 AM");
        assert_eq!(describe_cron("*/15 * * * *"), "Every 15 minutes");
        assert_eq!(describe_cron("0 9 1 * 1"), "On the schedule 0 9 1 * 1");
        assert_eq!(describe_cron("bogus"), "Not a valid schedule.");
    }
}
