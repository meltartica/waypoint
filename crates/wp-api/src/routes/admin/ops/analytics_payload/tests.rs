//! What the browser reads, asserted by name.
//!
//! These are not tests of arithmetic — `wp_admin::analytics` owns that and is tested
//! there. They are tests of the **wire names**, which are the thing that fails silently:
//! a field called `cache_read_tokens` instead of `cacheReadTokens` type-checks, serialises,
//! returns 200, and leaves a card showing zero. That is what shipped once, so each one is
//! pinned here rather than left to a browser sweep after a rebuild.

use super::*;
use chrono::NaiveDate;
use wp_admin::analytics::{totals as totals_of, Analytics, LoggedRequest, Totals};


fn at() -> chrono::NaiveDateTime {
    NaiveDate::from_ymd_opt(2026, 3, 15)
        .expect("a real date")
        .and_hms_opt(12, 0, 0)
        .expect("a real time")
}

fn aggregate() -> UsageAggregate {
    UsageAggregate {
        requests: 7,
        input: 100,
        cache_read: 40,
        cache_write: 10,
        output: 25,
        cost: 1.5,
    }
}

fn payload(range: Range, series: Vec<SeriesPoint>) -> (Analytics, UsageAggregate) {
    let whole = aggregate();
    let mut analytics = Analytics {
        range,
        since: at(),
        totals: totals_of(&whole, 2),
        series,
        by_model: vec![ModelRow {
            model: "gpt-4o".to_owned(),
            name: Some("GPT-4o".to_owned()),
            aggregate: whole,
        }],
        by_user: None,
    };
    analytics.by_user = Some(vec![UserRow {
        id: "user-1".to_owned(),
        user: "Win".to_owned(),
        email: "hi@wincs.dev".to_owned(),
        last_used: Some(at()),
        aggregate: whole,
    }]);
    (analytics, whole)
}

/// The five cards read these seven names. A missing one renders `$NaN` or `0`, never an error.
#[test]
fn the_totals_carry_every_name_the_cards_read() {
    let (analytics, whole) = payload(Range::Days, Vec::new());
    let totals = analytics_json(&analytics, &whole)["totals"].clone();
    for key in [
        "cost",
        "requests",
        "tokens",
        "unpriced",
        "cacheReadTokens",
        "cacheWriteTokens",
        "cacheReadShare",
    ] {
        assert!(totals.get(key).is_some(), "{key} missing from {totals}");
    }
    assert_eq!(totals["tokens"], 125);
    assert_eq!(totals["cacheReadTokens"], 40);
    assert_eq!(totals["unpriced"], 2);
}

/// The tables spread the aggregate rather than nesting it: `row.original.input`, not
/// `row.original.aggregate.input`.
#[test]
fn a_row_spreads_its_aggregate_instead_of_nesting_it() {
    let (analytics, whole) = payload(Range::Days, Vec::new());
    let body = analytics_json(&analytics, &whole);
    for (row, extra) in [
        (body["byModel"][0].clone(), vec!["model", "name"]),
        (body["byUser"][0].clone(), vec!["id", "user", "email", "lastUsed"]),
    ] {
        for key in
            ["requests", "input", "cacheRead", "cacheWrite", "output", "cost"].iter().copied()
        {
            assert!(row.get(key).is_some(), "{key} missing from {row}");
        }
        assert!(row.get("aggregate").is_none(), "{row}");
        for key in extra {
            assert!(row.get(key).is_some(), "{key} missing from {row}");
        }
    }
}

/// `total` is one bucket labelled `Total`, and it carries the real aggregate so the charts
/// and the cards cannot disagree.
#[test]
fn the_total_range_is_one_bucket_named_total() {
    let (analytics, whole) = payload(Range::Total, Vec::new());
    let series = &analytics_json(&analytics, &whole)["series"];
    assert_eq!(series.as_array().map(Vec::len), Some(1));
    assert_eq!(series[0]["bucket"], "Total");
    assert_eq!(series[0]["input"], 100);
    assert_eq!(series[0]["output"], 25);
    assert_eq!(series[0]["cost"], 1.5);
}

/// A bounded range sends one ISO instant per bucket: the page feeds it to `new Date(...)`.
#[test]
fn a_bounded_range_sends_one_iso_instant_per_bucket() {
    let point = SeriesPoint {
        bucket: at(),
        aggregate: aggregate(),
    };
    let (analytics, whole) = payload(Range::Days, vec![point]);
    let series = &analytics_json(&analytics, &whole)["series"];
    assert_eq!(series.as_array().map(Vec::len), Some(1));
    let bucket = series[0]["bucket"].as_str().unwrap_or_default();
    assert!(bucket.starts_with("2026-03-15T12:00:00"), "{bucket}");
    assert!(bucket.ends_with("+00:00") || bucket.ends_with('Z'), "{bucket}");
}

/// A person with no request in the window has no last use, and the dash depends on it being
/// null rather than the epoch.
#[test]
fn a_person_with_no_request_has_a_null_last_used() {
    let (mut analytics, whole) = payload(Range::Days, Vec::new());
    analytics.by_user = Some(vec![UserRow {
        id: "user-2".to_owned(),
        user: "Nobody".to_owned(),
        email: "nobody@example.com".to_owned(),
        last_used: None,
        aggregate: UsageAggregate::zero(),
    }]);
    assert_eq!(analytics_json(&analytics, &whole)["byUser"][0]["lastUsed"], Value::Null);
}

/// `byUser` is absent, not empty, for a caller without `usage.viewAll`: the page only mounts
/// the table when the field is there, and an empty array would read as "nobody used it".
#[test]
fn the_user_breakdown_is_absent_when_it_was_not_asked_for() {
    let (mut analytics, whole) = payload(Range::Days, Vec::new());
    analytics.by_user = None;
    assert!(analytics_json(&analytics, &whole).get("byUser").is_none());
}

/// The log table reads camelCase too, and one wrong name there blanks a column rather than
/// the page.
#[test]
fn a_request_row_carries_every_field_the_log_table_reads() {
    let item = LoggedRequest {
        id: "req-1".to_owned(),
        provider: "openai".to_owned(),
        model: "gpt-4o".to_owned(),
        name: Some("GPT-4o".to_owned()),
        input_tokens: 10,
        output_tokens: 20,
        cache_read_tokens: 1,
        cache_write_tokens: 2,
        cost: 0.25,
        unpriced: false,
        latency_ms: 900,
        ttft_ms: Some(300),
        tokens_per_second: Some(22.2),
        status: "success".to_owned(),
        status_code: 200,
        gateway_key_prefix: Some("sk_abc".to_owned()),
        client_ip: Some("127.0.0.1".to_owned()),
        user_agent: Some("curl".to_owned()),
        timestamp: at(),
    };
    let page = wp_admin::analytics::RequestPage {
        items: vec![item],
        total: wp_admin::analytics::TOTAL_CAP,
        total_capped: true,
        page: 1,
        page_size: 50,
        next_cursor: Some("v1.o.1.req-1".to_owned()),
        prev_cursor: Some("v1.n.2.req-2".to_owned()),
    };
    let body = request_page(&page);
    let row = &body["items"][0];
    for key in [
        "id",
        "provider",
        "model",
        "name",
        "inputTokens",
        "outputTokens",
        "cacheReadTokens",
        "cacheWriteTokens",
        "cost",
        "unpriced",
        "latencyMs",
        "ttftMs",
        "tokensPerSecond",
        "status",
        "statusCode",
        "gatewayKeyPrefix",
        "clientIp",
        "userAgent",
        "timestamp",
    ] {
        assert!(row.get(key).is_some(), "{key} missing from {row}");
    }
    assert_eq!(row["provider"], "openai");
    assert_eq!(body["pageSize"], 50);
    assert_eq!(body["page"], 1);
    assert_eq!(body["total"], wp_admin::analytics::TOTAL_CAP);
    assert_eq!(body["totalCapped"], true);
    assert_eq!(body["nextCursor"], "v1.o.1.req-1");
    assert_eq!(body["prevCursor"], "v1.n.2.req-2");
}

/// `Totals` here is only used to build fixtures; the assertion keeps it in scope so the
/// import is not a warning in one configuration and a missing name in another.
#[test]
fn the_totals_type_used_by_the_route_matches_the_payload() {
    let totals: Totals = totals_of(&aggregate(), 0);
    assert_eq!(totals.tokens, 125);
    assert_eq!(totals.requests, 7);
}
