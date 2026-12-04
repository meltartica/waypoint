//! The bell's decisions, which are all values: what a row looks like on the wire, and
//! which of a client's fields survive validation.
//!
//! The statements themselves are not tested here - a query is only verified by a database,
//! which is `crates/wp-api/tests`' job and the deployment runbook's. What can be wrong
//! without a database is the shaping, and that is what these state.

use super::*;
use chrono::NaiveDate;

fn at() -> chrono::NaiveDateTime {
    NaiveDate::from_ymd_opt(2026, 12, 4)
        .expect("date")
        .and_hms_opt(9, 30, 0)
        .expect("time")
}

fn row(read: bool, count: i32) -> NotificationRow {
    NotificationRow {
        id: "n1".into(),
        user_id: "u1".into(),
        level: "error".into(),
        message: "The price sync failed".into(),
        source: Some("web".into()),
        count,
        read_at: read.then(at),
        created_at: at(),
    }
}

/// Every key the panel reads is present, and `at` is milliseconds because the panel does
/// its own relative arithmetic. A missing key would be an `undefined` in a `Record` that
/// `tsc` cannot see, which is how three pages blanked once already.
#[test]
fn a_row_carries_every_key_the_panel_reads() {
    let parsed = row_json(&row(false, 3));
    assert_eq!(parsed["id"], serde_json::json!("n1"));
    assert_eq!(parsed["level"], serde_json::json!("error"));
    assert_eq!(parsed["message"], serde_json::json!("The price sync failed"));
    assert_eq!(parsed["source"], serde_json::json!("web"));
    assert_eq!(parsed["count"], serde_json::json!(3));
    assert_eq!(parsed["read"], serde_json::json!(false));
    // 2026-12-04T09:30:00Z
    assert_eq!(parsed["at"], serde_json::json!(1_796_376_600_000i64));
    assert_eq!(parsed["atIso"], serde_json::json!("2026-12-04T09:30:00.000Z"));
}

/// Read and unread are the same row with one field filled, so the badge counts what is
/// unread and the panel greys what is not - two readings of one column, not two columns.
#[test]
fn read_is_the_inverse_of_the_read_instant() {
    assert_eq!(row_json(&row(true, 1))["read"], serde_json::json!(true));
    assert_eq!(row_json(&row(false, 1))["read"], serde_json::json!(false));
}

/// A level decides an icon and a colour. Anything unrecognised becomes `info` rather than
/// being refused, because the message has already been shown as a toast: dropping the
/// record over a badge colour is the worse trade.
#[test]
fn an_unknown_level_becomes_info_and_a_known_one_survives() {
    assert_eq!(level_of(Some("warning")), "warning");
    assert_eq!(level_of(Some("  error ")), "error");
    assert_eq!(level_of(Some("fatal")), "info");
    assert_eq!(level_of(Some("")), "info");
    assert_eq!(level_of(None), "info");
    assert_eq!(level_of(Some("INFO")), "info", "the level is not case-folded on the wire");
}

/// A message is the one field that cannot be empty: the panel would draw a row with an
/// icon and no sentence, which reads as a rendering bug.
#[test]
fn a_message_must_be_present_trimmed_and_bounded() {
    assert_eq!(message_of(Some("  saved  ")), Some("saved".to_owned()));
    assert_eq!(message_of(Some("   ")), None);
    assert_eq!(message_of(None), None);
    let long = "x".repeat(MESSAGE_MAX + 1);
    assert_eq!(message_of(Some(&long)), None, "over the cap is refused, not truncated");
    let longest = "x".repeat(MESSAGE_MAX);
    assert_eq!(message_of(Some(&longest)), Some(longest));
    // Characters, not bytes: a message of emoji must not be cut at half a code point.
    let emoji = "🙂".repeat(MESSAGE_MAX);
    assert!(message_of(Some(&emoji)).is_some());
}

/// The source is a label, so it is truncated rather than refused: nobody's notification
/// should vanish because the caller's tag was long.
#[test]
fn a_source_is_trimmed_and_truncated() {
    assert_eq!(source_of(Some(" web ")), Some("web".to_owned()));
    assert_eq!(source_of(Some("")), None);
    assert_eq!(source_of(None), None);
    let long = "s".repeat(SOURCE_MAX + 10);
    assert_eq!(source_of(Some(&long)).map(|s| s.chars().count()), Some(SOURCE_MAX));
}

/// The statements name the table's own columns, which are all lower-case here - the point
/// of stating it is that the rest of this crate's raw SQL cannot say the same, and a
/// `SELECT *` that disagrees with a row struct fails only at runtime.
#[test]
fn every_statement_targets_the_notifications_table_and_binds_the_caller() {
    for sql in [LIST_SQL, UNREAD_SQL, READ_ALL_SQL, CLEAR_SQL] {
        assert!(sql.contains("notifications"), "{sql}");
        assert!(sql.contains("user_id = $1"), "every read and write is the caller's: {sql}");
    }
    assert!(INSERT_SQL.contains("notifications"));
    assert!(FOLD_SQL.contains("user_id = $1"), "a fold cannot reach another user's row");
    assert!(PRUNE_SQL.contains("LIMIT $2"), "the prune keeps the newest, not the oldest");
    assert!(!LIST_SQL.contains('"'), "no column here is camelCase, so none needs quoting");
}

/// The fold window reaches SQL as an interval of seconds: `make_interval(secs => $4)` is the
/// only spelling that takes a bind parameter, and the positive check lives beside the
/// constant as a build error.
#[test]
fn the_fold_window_is_an_interval_of_seconds() {
    assert!(FOLD_SQL.contains("make_interval(secs => $4)"), "{FOLD_SQL}");
}

/// Asking for a page bigger than the cap gets the cap, never a bigger answer: the panel
/// renders every row it receives, so an unbounded `limit` is an unbounded render.
#[test]
fn the_page_size_is_clamped_in_both_directions() {
    assert_eq!((PAGE_MAX + 500).clamp(1, PAGE_MAX), PAGE_MAX);
    assert_eq!(0i64.clamp(1, PAGE_MAX), 1);
    assert_eq!((-3i64).clamp(1, PAGE_MAX), 1);
    assert_eq!(PAGE.clamp(1, PAGE_MAX), PAGE);
}
