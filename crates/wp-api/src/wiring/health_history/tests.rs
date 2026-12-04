//! The history fill and the sample throttle, without a database.
//!
//! The failure this guards against is silent and flattering: an array that only holds sampled
//! days makes a gateway that was down for a week read as 100% up, because the days it was down
//! were never sampled and therefore never counted.

use super::*;

fn day(key: &str, api: &str, database: &str) -> Day {
    Day {
        day: key.to_owned(),
        api: api.to_owned(),
        database: database.to_owned(),
        console: PageStatus::OK.to_owned(),
        chat: PageStatus::OK.to_owned(),
    }
}

fn today() -> NaiveDate {
    NaiveDate::from_ymd_opt(2026, 12, 4).expect("a real date")
}

fn at(hour: u32) -> NaiveDateTime {
    today().and_hms_opt(hour, 0, 0).expect("a real time")
}

/// One entry per day, oldest first, and today last.
#[test]
fn the_window_has_one_entry_per_day_ending_today() {
    let history = fill(&[day("2026-12-04", "ok", "ok")], today(), 3);
    assert_eq!(history.len(), 3);
    assert_eq!(history.api, vec!["unknown", "unknown", "ok"]);
    assert_eq!(history.database, vec!["unknown", "unknown", "ok"]);
}

/// Every column is filled, not just the two that predate the page split: a console history that
/// stayed empty while the API bars filled would draw a permanently blank row.
#[test]
fn every_column_lands_on_its_own_date() {
    let history = fill(&[day("2026-12-04", "ok", "down")], today(), 2);
    assert_eq!(history.console, vec!["unknown", "ok"]);
    assert_eq!(history.chat, vec!["unknown", "ok"]);
}

/// A day nobody sampled is `unknown`, not `ok`: counting it as up is what makes an outage
/// disappear from the percentage.
#[test]
fn an_unsampled_day_is_unknown_not_ok() {
    let history = fill(&[], today(), HISTORY_DAYS);
    assert!(history.api.iter().all(|entry| entry == UNKNOWN));
    assert!(history.console.iter().all(|entry| entry == UNKNOWN));
    assert!(history.chat.iter().all(|entry| entry == UNKNOWN));
    assert_eq!(history.up_count(), 0);
}

/// A sampled day lands in its own slot even when the rows arrive out of order.
#[test]
fn a_sample_lands_on_its_own_date() {
    let sampled = vec![
        day("2026-12-04", "ok", "ok"),
        day("2026-12-02", "degraded", "down"),
    ];
    let history = fill(&sampled, today(), 4);
    assert_eq!(
        history.api,
        vec!["unknown", "degraded", "unknown", "ok"],
        "oldest first: the 2nd was degraded, the 3rd was never sampled"
    );
    assert_eq!(history.database[1], "down");
}

/// The percentage the page prints counts statuses, so it is computed from the filled window.
#[test]
fn the_up_count_matches_the_bars() {
    let sampled = vec![day("2026-12-03", "ok", "ok"), day("2026-12-04", "ok", "ok")];
    let history = fill(&sampled, today(), 4);
    assert_eq!(history.up_count(), 2);
    assert_eq!(history.len(), 4);
}

/// The cutoff is midnight of the first day in the window, so "90 days" means 90 date buckets
/// rather than 89 and a partial one.
#[test]
fn the_cutoff_is_midnight_of_the_first_day() {
    let cutoff = cut_off(today(), 90);
    assert_eq!(
        cutoff,
        NaiveDate::from_ymd_opt(2026, 9, 6)
            .expect("a real date")
            .and_hms_opt(0, 0, 0)
            .expect("midnight")
    );
    assert_eq!(cut_off(today(), 1), today().and_hms_opt(0, 0, 0).expect("midnight"));
}

/// A bad day count cannot panic, it just yields an empty window.
#[test]
fn a_negative_span_yields_an_empty_history() {
    assert!(History::empty(-1).is_empty());
    assert!(fill(&[], today(), -5).is_empty());
}

/// An empty table is always due, or a fresh instance would never write its first sample and the
/// page would stay blank forever.
#[test]
fn the_first_sample_is_due() {
    assert!(due(None, at(9), 300_000));
}

/// Inside the interval nothing is written, and at the interval it is: one row per window is the
/// whole point of the throttle.
#[test]
fn a_sample_is_due_once_per_interval() {
    let latest = Latest {
        at: at(9),
        console: PageStatus::OK.to_owned(),
        chat: PageStatus::UNKNOWN.to_owned(),
    };
    assert!(!due(Some(&latest), at(9), 300_000));
    assert!(due(Some(&latest), at(10), 300_000));
}

/// A clock that goes backwards cannot pin the table unwritten: a negative interval is "sample
/// every time", never "never sample".
#[test]
fn a_nonsense_interval_samples_rather_than_freezes() {
    let latest = Latest { at: at(9), console: "ok".to_owned(), chat: "ok".to_owned() };
    assert!(due(Some(&latest), at(9), -1));
}

/// Between samples the two page columns are read back rather than re-probed, which is what makes
/// the column a history instead of a live sensor.
#[test]
fn the_stored_pages_come_back_between_samples() {
    let latest = Latest {
        at: at(9),
        console: PageStatus::OK.to_owned(),
        chat: PageStatus::DOWN.to_owned(),
    };
    let pages = latest.pages();
    assert_eq!(pages.console, PageStatus::OK);
    assert_eq!(pages.chat, PageStatus::DOWN);
}

/// The statements must name the table they aggregate over, and must name the page columns
/// explicitly: `console_status` and `chat_status` are snake_case in the table, and a row struct
/// that never names them fails only once a row arrives.
#[test]
fn the_history_statements_are_well_formed() {
    assert!(READ_SQL.contains("FROM health_checks"));
    assert!(READ_SQL.contains("date_trunc('day'"));
    assert!(READ_SQL.contains("array_agg(api_status ORDER BY created_at DESC)"));
    assert!(READ_SQL.contains("array_agg(console_status"));
    assert!(READ_SQL.contains("array_agg(chat_status"));
    assert!(LATEST_SQL.contains("console_status"));
    assert!(LATEST_SQL.contains("chat_status"));
    assert!(INSERT_SQL.contains("console_status, chat_status"), "{INSERT_SQL}");
    assert!(INSERT_SQL.contains("$1, $2, $3, $4, $5"), "{INSERT_SQL}");
    // Postgres rejects several statements in one prepared statement, so no interior semicolon.
    for sql in [READ_SQL, LATEST_SQL, INSERT_SQL, PRUNE_SQL] {
        assert!(!sql.trim_end_matches(';').contains(';'), "{sql}");
    }
}
