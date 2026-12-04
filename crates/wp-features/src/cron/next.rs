//! The next time strictly after `from` that matches an expression.
//!
//! Ported from `nextCronTime`. Two rules decide almost every surprising case:
//!
//! - **It starts at the next whole minute.** A task scheduled for 09:00 that is created at
//!   09:00:30 runs **tomorrow**, not 30 seconds ago. Starting from the current instant and
//!   rounding would make a task fire immediately on creation, which reads as "the schedule
//!   did not apply".
//! - **Day-of-month and day-of-week are an OR when both are restricted**, and the
//!   unrestricted one decides alone otherwise. `0 9 1 * 1` means "the 1st, **or** any
//!   Monday" — the historical behaviour every cron implementation keeps, and the opposite
//!   of what a reader expects from an AND.
//!
//! ## Why minute-by-minute, and why that is not a performance problem
//!
//! There are 2,108,160 minutes in four years and the walk stops at the first match, so the
//! worst case is one valid field set matching later than four years out — which no valid
//! expression does. The bound exists so a bug cannot spin forever, and the TS version used
//! exactly this loop. A jump-based algorithm would be faster and much easier to get subtly
//! wrong, and this runs once per task per sweep.

use chrono::{Datelike, NaiveDateTime, Timelike};

use crate::cron::{parse::DAY_OF_WEEK, ParsedCron};

/// Four years of minutes: generous, finite, and enough for any expression a person writes.
pub const MAX_MINUTES: usize = 60 * 24 * 366 * 4;

/// The first matching minute strictly after `from`.
pub fn next_after(parsed: &ParsedCron, from: NaiveDateTime) -> Option<NaiveDateTime> {
    // The next whole minute: drop the seconds and add one.
    let mut cursor = from
        .with_second(0)?
        .with_nanosecond(0)?
        .checked_add_signed(chrono::Duration::minutes(1))?;
    for _ in 0..MAX_MINUTES {
        if allows(parsed, cursor) {
            return Some(cursor);
        }
        cursor = cursor.checked_add_signed(chrono::Duration::minutes(1))?;
    }
    None
}

/// Whether this minute matches every field, including the two day rules.
pub fn allows(parsed: &ParsedCron, at: NaiveDateTime) -> bool {
    let minute = at.minute() as u8;
    let hour = at.hour() as u8;
    let month = at.month() as u8;
    if !parsed.values[0].contains(&minute)
        || !parsed.values[1].contains(&hour)
        || !parsed.values[3].contains(&month)
    {
        return false;
    }
    let day_of_month = parsed.values[2].contains(&(at.day() as u8));
    let day_of_week = parsed.values[DAY_OF_WEEK]
        .contains(&(at.weekday().num_days_from_sunday() as u8));

    if !parsed.wildcard[2] && !parsed.wildcard[DAY_OF_WEEK] {
        // Both restricted: OR, which is the historical behaviour.
        day_of_month || day_of_week
    } else if parsed.wildcard[2] {
        // Only day-of-week is restricted, so it decides (and a wildcard always matches).
        parsed.wildcard[DAY_OF_WEEK] || day_of_week
    } else {
        day_of_month
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::cron::parse_cron;
    use chrono::NaiveDate;

    fn at(year: i32, month: u32, day: u32, hour: u32, minute: u32, second: u32) -> NaiveDateTime {
        NaiveDate::from_ymd_opt(year, month, day)
            .unwrap()
            .and_hms_opt(hour, minute, second)
            .unwrap()
    }

    fn next(expression: &str, from: NaiveDateTime) -> NaiveDateTime {
        let parsed = parse_cron(expression).expect("a valid expression");
        next_after(&parsed, from).expect("a next time")
    }

    /// **The invariant.** A 09:00 task created at 09:00:30 runs tomorrow, and one created at
    /// 08:59:30 runs in thirty seconds.
    #[test]
    fn the_search_starts_at_the_next_whole_minute() {
        let nine = "0 9 * * *";
        assert_eq!(
            next(nine, at(2026, 3, 2, 9, 0, 30)),
            at(2026, 3, 3, 9, 0, 0),
            "created mid-minute, so the next occurrence is tomorrow"
        );
        assert_eq!(
            next(nine, at(2026, 3, 2, 8, 59, 30)),
            at(2026, 3, 2, 9, 0, 0)
        );
        // At exactly the boundary the next one is tomorrow: strictly after.
        assert_eq!(
            next(nine, at(2026, 3, 2, 9, 0, 0)),
            at(2026, 3, 3, 9, 0, 0)
        );
    }

    /// **The invariant.** `0 9 1 * 1` is the 1st OR any Monday, and an unrestricted field
    /// alone decides.
    #[test]
    fn the_two_day_fields_are_an_or_when_both_are_restricted() {
        let expression = "0 9 1 * 1";
        // 2026-03-01 is a Sunday, 2026-03-02 a Monday: the Monday wins over the 1st.
        assert_eq!(
            next(expression, at(2026, 3, 1, 10, 0, 0)),
            at(2026, 3, 2, 9, 0, 0)
        );
        // On a Monday itself, the next match is the following day? No: the next Monday.
        assert_eq!(
            next(expression, at(2026, 3, 2, 9, 0, 0)),
            at(2026, 3, 9, 9, 0, 0)
        );

        // Day-of-month only: the 15th, whatever weekday it is.
        let dom_only = "0 9 15 * *";
        assert_eq!(
            next(dom_only, at(2026, 3, 2, 0, 0, 0)),
            at(2026, 3, 15, 9, 0, 0)
        );
        // Day-of-week only: the next Monday.
        let dow_only = "0 9 * * 1";
        assert_eq!(
            next(dow_only, at(2026, 3, 2, 10, 0, 0)),
            at(2026, 3, 9, 9, 0, 0)
        );
        // Sunday written as 7 matches Sunday written as 0's day.
        assert_eq!(
            next("0 9 * * 7", at(2026, 3, 1, 0, 0, 0)),
            at(2026, 3, 1, 9, 0, 0),
            "2026-03-01 is a Sunday"
        );
    }

    /// A month restriction and a stepped minute both narrow the answer, and every-minute
    /// expressions resolve to the next minute.
    #[test]
    fn month_and_step_restrictions_are_honoured() {
        assert_eq!(
            next("*/15 * * * *", at(2026, 3, 2, 10, 7, 0)),
            at(2026, 3, 2, 10, 15, 0)
        );
        assert_eq!(
            next("0 9 1 6 *", at(2026, 3, 2, 0, 0, 0)),
            at(2026, 6, 1, 9, 0, 0),
            "the next June"
        );
        assert_eq!(next("* * * * *", at(2026, 3, 2, 10, 7, 41)), at(2026, 3, 2, 10, 8, 0));
    }
}
