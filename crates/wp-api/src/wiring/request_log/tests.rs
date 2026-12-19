//! The mapping from a stored row to the page-facing item, without a database.
//!
//! Every failure mode here is a silent one: a count decoded into the wrong field blanks a
//! column, and a negative integer cast to `u32` prints four billion. Neither raises an error,
//! so both are pinned here.

use super::*;
use chrono::NaiveDate;

fn at() -> NaiveDateTime {
    NaiveDate::from_ymd_opt(2026, 3, 15)
        .expect("a real date")
        .and_hms_opt(9, 30, 0)
        .expect("a real time")
}

fn row() -> LogRow {
    LogRow {
        id: "req-1".to_owned(),
        provider: "openai".to_owned(),
        model: "gpt-4o".to_owned(),
        input_tokens: 120,
        output_tokens: 30,
        cache_read_tokens: 12,
        cache_write_tokens: 3,
        cost: 0.42,
        unpriced: false,
        latency_ms: 1500,
        ttft_ms: Some(400),
        status: "success".to_owned(),
        status_code: Some(200),
        gateway_key_prefix: Some("sk_ab".to_owned()),
        client_ip: Some("10.0.0.1".to_owned()),
        user_agent: Some("curl/8".to_owned()),
        timestamp: at(),
    }
}

/// The four counters land in the four distinct fields the table renders.
#[test]
fn each_counter_lands_in_its_own_field() {
    let item = item_of(row());
    assert_eq!(item.input_tokens, 120);
    assert_eq!(item.output_tokens, 30);
    assert_eq!(item.cache_read_tokens, 12);
    assert_eq!(item.cache_write_tokens, 3);
    assert_eq!(item.latency_ms, 1500);
    assert_eq!(item.ttft_ms, Some(400));
}

/// A missing measurement stays missing: `None`, not zero. A zero TTFT would claim the first
/// token arrived instantly, which is the opposite of "this request was buffered".
#[test]
fn an_unmeasured_ttft_stays_null() {
    let mut stored = row();
    stored.ttft_ms = None;
    assert_eq!(item_of(stored).ttft_ms, None);
}

/// A row written before `status_code` existed still reads, and the status word carries it.
#[test]
fn a_row_without_a_status_code_still_maps() {
    let mut stored = row();
    stored.status_code = None;
    let item = item_of(stored);
    assert_eq!(item.status_code, None);
    assert_eq!(item.status, "success");
}

/// A negative counter is impossible in the column, but `as u32` would print 4,294,967,295 on
/// a dashboard rather than fail. Clamping is the cheaper surprise.
#[test]
fn a_negative_counter_does_not_wrap_into_four_billion() {
    assert_eq!(count(-1), 0);
    assert_eq!(count(0), 0);
    assert_eq!(count(i32::MAX), i32::MAX as u32);
}

/// The log query names sixteen columns and one of them is camelCase: unquoted, Postgres folds
/// it to `timestamp` and the statement fails at runtime with `column timestamp does not exist`.
#[test]
fn the_log_statements_quote_the_camel_case_column() {
    assert!(COLUMNS.contains("\"timestamp\""), "{COLUMNS}");
    assert!(COUNT_SQL.contains("\"timestamp\""), "{COUNT_SQL}");
    assert!(!COUNT_SQL.contains(" timestamp "), "{COUNT_SQL}");
    // The count and the page must filter identically, or the pager divides by a number that
    // does not describe the rows it is paging.
    assert!(COUNT_SQL.contains("user_id = $2"), "{COUNT_SQL}");
    for sql in [first_sql(), older_sql(), newer_sql()] {
        assert!(sql.contains("\"timestamp\""), "{sql}");
        assert!(sql.contains("user_id = $2"), "{sql}");
        assert!(!sql.contains(" timestamp "), "{sql}");
    }
}

/// Paging steps strictly past the `(timestamp, id)` boundary in both directions and never
/// offsets. Equal timestamps use `id` so a page cannot repeat or skip rows written in the
/// same millisecond.
#[test]
fn the_page_queries_are_keyset_on_timestamp_then_id() {
    let first = first_sql();
    assert!(first.contains("ORDER BY \"timestamp\" DESC, id DESC LIMIT $3"), "{first}");

    let older = older_sql();
    assert!(
        older.contains("(\"timestamp\" < $3 OR (\"timestamp\" = $3 AND id < $4))"),
        "{older}"
    );
    assert!(older.contains("ORDER BY \"timestamp\" DESC, id DESC LIMIT $5"), "{older}");

    let newer = newer_sql();
    assert!(
        newer.contains("(\"timestamp\" > $3 OR (\"timestamp\" = $3 AND id > $4))"),
        "{newer}"
    );
    assert!(newer.contains("ORDER BY \"timestamp\" ASC, id ASC LIMIT $5"), "{newer}");

    for sql in [&first, &older, &newer] {
        assert!(!sql.contains("OFFSET"), "{sql}");
    }
}

/// The total count stops at the documented cap instead of scanning a whole range.
#[test]
fn the_total_count_is_bounded_by_the_cap() {
    assert!(COUNT_SQL.contains("FROM ( SELECT 1 FROM requests"), "{COUNT_SQL}");
    assert!(COUNT_SQL.contains("LIMIT $3"), "{COUNT_SQL}");
    assert_eq!(TOTAL_CAP, 10_000);
}

/// A provider id this build does not recognise is still readable as data.
#[test]
fn an_unknown_provider_is_carried_through_as_text() {
    let mut stored = row();
    stored.provider = "some_future_provider".to_owned();
    assert_eq!(item_of(stored).provider, "some_future_provider");
}
