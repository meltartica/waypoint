//! The session sweep's decisions, as values: the cutoffs, and the columns the
//! statements read.

use chrono::NaiveDateTime;

use super::{
    cutoffs, Cutoffs, Sweep, DEAD_SQL, REVOKED_SQL, TRIM_SQL,
};

fn now() -> NaiveDateTime {
    NaiveDateTime::parse_from_str("2026-06-01 00:00:00", "%Y-%m-%d %H:%M:%S").expect("fixture")
}

fn days(count: i64) -> i64 {
    count * 24 * 60 * 60 * 1000
}

#[test]
fn a_session_is_only_ever_deleted_once_it_cannot_authenticate() {
    // Retention 90 days, refresh 7: the live cutoff is the retention, so a row is kept
    // for the whole window the operator asked for.
    let Cutoffs {
        revoked_before,
        dead_before,
    } = cutoffs(days(90), days(7), now());
    assert_eq!(revoked_before, now() - chrono::Duration::days(90));
    assert_eq!(dead_before, now() - chrono::Duration::days(90));
}

#[test]
fn a_longer_refresh_lifetime_extends_the_live_cutoff() {
    // The trap: retention 30 days but a 60-day refresh token. Cutting the live cutoff at
    // the retention would delete a row whose token is still presentable, which is R1 with
    // a different trigger.
    let Cutoffs { dead_before, .. } = cutoffs(days(30), days(60), now());
    assert_eq!(dead_before, now() - chrono::Duration::days(60));
}

#[test]
fn a_negative_lifetime_is_treated_as_zero_rather_than_as_reversed_time() {
    // `now - (0 - 5 days)` would be in the future and delete everything.
    let Cutoffs {
        revoked_before,
        dead_before,
    } = cutoffs(-days(5), -days(1), now());
    assert_eq!(revoked_before, now());
    assert_eq!(dead_before, now());
}

#[test]
fn the_statements_name_the_columns_that_fix_r1() {
    // These three substrings are the whole finding: a delete that ignores `revoked_at`
    // signs live sessions out, and one that does not exclude live rows removes history
    // the sessions page renders.
    assert!(REVOKED_SQL.contains("revoked_at IS NOT NULL"), "{REVOKED_SQL}");
    assert!(DEAD_SQL.contains("revoked_at IS NULL"), "{DEAD_SQL}");
    assert!(DEAD_SQL.contains("COALESCE(last_used_at"), "{DEAD_SQL}");
    assert!(TRIM_SQL.contains("t.revoked_at > s.revoked_at"), "{TRIM_SQL}");
    // Per-user, which is what makes "keep the newest 50" mean fifty per person and not
    // fifty in the whole instance.
    assert!(TRIM_SQL.contains("t.user_id = s.user_id"), "{TRIM_SQL}");
}

#[test]
fn the_counts_add_up() {
    let sweep = Sweep {
        revoked: 3,
        dead: 4,
        trimmed: 5,
    };
    assert_eq!(sweep.total(), 12);
    assert_eq!(Sweep::default().total(), 0);
}
