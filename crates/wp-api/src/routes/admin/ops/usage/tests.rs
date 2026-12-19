//! Route-level rules for the request-log keyset parameters, without a database.

use super::*;

/// Absent or `page=1` is the first keyset page, so Dashboard's fixed `page=1` still works.
#[test]
fn the_first_page_needs_no_cursor() {
    assert!(position_of(None, None).expect("first page").is_none());
    assert!(position_of(Some(1), None).expect("page 1").is_none());
}

/// A valid cursor selects the boundary and its direction; page numbers do not matter then.
#[test]
fn a_cursor_resolves_to_its_direction() {
    let older = wp_admin::analytics::Cursor::older(
        chrono::NaiveDate::from_ymd_opt(2026, 3, 15)
            .expect("a real date")
            .and_hms_opt(9, 30, 0)
            .expect("a real time"),
        "req-1",
    )
    .encode();
    let parsed = position_of(None, Some(&older))
        .expect("valid cursor")
        .expect("cursor");
    assert_eq!(parsed.direction, wp_admin::analytics::CursorDirection::Older);
    assert_eq!(parsed.id, "req-1");
    assert!(
        position_of(Some(1), Some(&older))
            .expect("cursor wins over legacy page")
            .is_some()
    );
}

/// Offset page numbers deeper than 1 are refused with a named 400 rather than scanning.
#[test]
fn legacy_pages_past_one_are_refused() {
    let error = position_of(Some(2), None).expect_err("page 2 retired");
    assert_eq!(error.status(), 400);
    assert_eq!(error.code(), "PAGE_GONE");
}

/// A malformed cursor is refused, not treated as the first page: that would silently show
/// the wrong rows at the top of the log.
#[test]
fn a_malformed_cursor_is_a_named_400() {
    let error = position_of(None, Some("not-a-cursor")).expect_err("bad cursor");
    assert_eq!(error.status(), 400);
    assert_eq!(error.code(), "INVALID_CURSOR");
}
