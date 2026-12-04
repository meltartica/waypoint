//! Tests for the normalized window shape and the shared JSON reading.

use super::*;
use serde_json::json;

fn at(day: u32) -> NaiveDateTime {
    chrono::NaiveDate::from_ymd_opt(2026, 3, day)
        .expect("a real date")
        .and_hms_opt(12, 0, 0)
        .expect("a real time")
}

/// A percentage is clamped into range and the remaining figure is derived from the clamped
/// value, so "120% used" shows as 0% remaining rather than -20%.
#[test]
fn a_percentage_is_clamped_and_the_remainder_is_derived() {
    assert_eq!(clamp_percent(120.0), 100.0);
    assert_eq!(clamp_percent(-5.0), 0.0);
    assert_eq!(clamp_percent(f64::NAN), 0.0);
    let window = build_window("session", "Session", 120.0, None);
    assert_eq!(window.used_percent, 100.0);
    assert_eq!(window.remaining_percent, 0.0);
    assert_eq!(window.unit, QuotaUnit::Percent);
    assert_eq!(QuotaUnit::Usd.as_str(), "USD");
    assert_eq!(QuotaUnit::Requests.as_str(), "requests");
}

/// A reset instant arrives as an ISO date, epoch seconds, epoch milliseconds or a count of
/// seconds from now. All four become one ISO string.
#[test]
fn a_reset_instant_is_read_in_every_shape_a_provider_sends() {
    let iso = record(Some(&json!({"resetsAt": "2026-03-31T00:00:00Z"})));
    assert_eq!(
        parse_reset_at(&iso, at(15)).as_deref(),
        Some("2026-03-31T00:00:00.000Z")
    );

    let seconds = record(Some(&json!({"reset_at": 1_774_915_200})));
    assert_eq!(
        parse_reset_at(&seconds, at(15)).as_deref(),
        Some("2026-03-31T00:00:00.000Z")
    );

    let millis = record(Some(&json!({"resetAt": 1_774_915_200_000_i64})));
    assert_eq!(
        parse_reset_at(&millis, at(15)).as_deref(),
        Some("2026-03-31T00:00:00.000Z"),
        "milliseconds must not be read as seconds"
    );

    let relative = record(Some(&json!({"reset_after_seconds": 3_600})));
    assert_eq!(
        parse_reset_at(&relative, at(15)).as_deref(),
        Some("2026-03-15T13:00:00.000Z")
    );

    assert_eq!(parse_reset_at(&record(Some(&json!({}))), at(15)), None);
    assert_eq!(iso_from_epoch(Some(&json!(0))), None, "epoch zero is not a reset");
    assert_eq!(iso_from_date_string(Some(&json!("not a date"))), None);
    assert_eq!(iso_from_date_string(Some(&json!("   "))), None);
}

/// The two field readers: `to_number` accepts a numeric string, and `record` turns anything
/// that is not an object into an empty map, which is why a changed shape is "no windows"
/// rather than a crash.
#[test]
fn a_numeric_string_and_a_non_object_are_read_without_panicking() {
    assert_eq!(to_number(Some(&json!("12.5"))), Some(12.5));
    assert_eq!(to_number(Some(&json!(7))), Some(7.0));
    assert_eq!(to_number(Some(&json!("twelve"))), None);
    assert_eq!(to_number(None), None);

    let source = record(Some(&json!({"a": 1, "camelCase": 2, "nothing": null})));
    assert_eq!(to_number(field(&source, &["missing", "a"])), Some(1.0));
    assert_eq!(
        to_number(field(&source, &["nothing"])),
        None,
        "a null value is treated as absent so the next name is tried"
    );
    assert!(record(Some(&json!([1, 2, 3]))).is_empty());
    assert!(record(Some(&json!("text"))).is_empty());
    assert!(record(None).is_empty());
}
