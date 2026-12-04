//! The pure parts of the price tick: what its outcome says, and what counts as a write.

use super::Tick;

#[test]
fn a_disabled_interval_says_so_instead_of_looking_fresh() {
    // Not due and disabled are both "nothing happened", and confusing them is how an
    // operator reads a disabled refresh as a healthy one.
    let disabled = Tick::Disabled.message();
    assert!(disabled.contains("disabled"), "{disabled}");
    assert!(disabled.contains("syncIntervalHours"), "{disabled}");

    let not_due = Tick::NotDue {
        age_hours: Some(2.5),
    }
    .message();
    assert!(not_due.contains("not due"), "{not_due}");
    assert!(not_due.contains("2.5"), "{not_due}");
}

#[test]
fn a_refresh_of_zero_rows_is_not_a_write() {
    // A payload that matched nothing must not read as a successful refresh: it means the
    // price snapshot cannot name these models, not that they were re-priced.
    assert!(!Tick::Refreshed {
        rows: 10,
        upserted: 0
    }
    .wrote_something());
    assert!(Tick::Refreshed {
        rows: 10,
        upserted: 10
    }
    .wrote_something());
    assert!(!Tick::Failed("offline".to_owned()).wrote_something());
    assert!(!Tick::Disabled.wrote_something());

    let failed = Tick::Failed("models.dev responded 503".to_owned()).message();
    assert!(failed.starts_with("failed: "), "{failed}");
}
