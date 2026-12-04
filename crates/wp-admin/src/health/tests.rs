//! Tests for account health: which failures bench, and never the last account.

use super::*;
use chrono::NaiveDate;

#[derive(Debug, PartialEq, Eq)]
struct PoolAccount(&'static str);

impl Identified for PoolAccount {
    fn account_id(&self) -> &str {
        self.0
    }
}

fn at(minutes: i64) -> NaiveDateTime {
    NaiveDate::from_ymd_opt(2026, 3, 1)
        .expect("a real date")
        .and_hms_opt(12, 0, 0)
        .expect("a real time")
        + Duration::minutes(minutes)
}

fn ttl() -> Duration {
    Duration::seconds(120)
}

/// **The invariant.** Only deterministic failures bench an account. 429 and 5xx are
/// transient, and benching on them removes a healthy account exactly when the pool
/// is under pressure.
#[test]
fn only_deterministic_failures_bench_an_account() {
    for status in [401_u16, 402, 403, 404] {
        assert!(is_deterministic(status));
        assert_eq!(bench_reason(Some(status), ""), Some(BenchReason::Http(status)));
    }
    for status in [429_u16, 500, 502, 503, 504, 400] {
        assert_eq!(bench_reason(Some(status), "upstream said no"), None, "{status}");
    }
    assert_eq!(bench_reason(None, ""), None);
    // A dead balance in prose, with no useful status, is still deterministic.
    for message in [
        "Insufficient account funds",
        "insufficient credits remaining",
        "Quota exceeded for this plan",
        "no credit left",
    ] {
        assert_eq!(bench_reason(None, message), Some(BenchReason::NoFunds), "{message}");
    }
    // A rate-limit message is not a funds message.
    assert_eq!(bench_reason(None, "rate limit reached, retry in 20s"), None);
    assert_eq!(BenchReason::NoFunds.describe(), "no funds");
}

/// **The invariant.** Never bench the last usable account: a fully benched pool
/// degrades to trying anyway, rather than failing a request that might have worked.
#[test]
fn the_last_usable_account_is_never_benched() {
    let mut table = BenchTable::new();
    let pool = [PoolAccount("a1"), PoolAccount("a2")];
    table.bench("a1", BenchReason::Http(401), ttl(), at(0));

    let one_left = table.partition(&pool, at(0));
    assert_eq!(one_left.usable, vec![&pool[1]]);
    assert_eq!(one_left.skipped, vec![&pool[0]]);

    table.bench("a2", BenchReason::NoFunds, ttl(), at(0));
    let all_benched = table.partition(&pool, at(0));
    assert_eq!(
        all_benched.usable,
        vec![&pool[0], &pool[1]],
        "a fully benched pool degrades to the old behaviour"
    );
    assert!(all_benched.skipped.is_empty());
}

/// A bench expires on its own, and the expiry purges the entry so the table cannot
/// grow without bound. Re-benching the same reason inside the window is not news.
#[test]
fn a_bench_expires_and_repeats_are_not_reported_twice() {
    let mut table = BenchTable::new();
    assert!(table.bench("a1", BenchReason::Http(401), ttl(), at(0)), "first bench is news");
    assert!(
        table.bench("a2", BenchReason::Http(401), ttl(), at(0)),
        "a different account is its own news"
    );
    assert!(
        !table.bench("a1", BenchReason::Http(401), ttl(), at(1)),
        "the same account and reason inside the window is not"
    );
    assert_eq!(table.reason("a1", at(1)), Some(BenchReason::Http(401)));
    assert!(!table.is_benched("a1", at(3)), "120s later the bench is over");
    assert_eq!(table.len(), 1, "a2 has not been read yet, so it is still benched");
    assert!(!table.is_benched("a2", at(3)));
    assert!(table.is_empty(), "an expired entry is purged on read");
}

/// A peer's bench never shortens a local one: a later expiry wins, an earlier one
/// is ignored, and one already in the past changes nothing.
#[test]
fn a_remote_bench_never_shortens_a_local_one() {
    let mut table = BenchTable::new();
    table.bench("a1", BenchReason::NoFunds, Duration::seconds(300), at(0));

    assert!(!table.apply_remote("a1", at(2), BenchReason::Http(401), at(0)));
    assert_eq!(table.reason("a1", at(4)), Some(BenchReason::NoFunds));

    assert!(table.apply_remote("a1", at(6), BenchReason::Http(401), at(0)));
    assert_eq!(table.reason("a1", at(5)), Some(BenchReason::Http(401)));

    assert!(!table.apply_remote("a2", at(-10), BenchReason::Http(401), at(0)));
    assert!(!table.is_benched("a2", at(0)), "an expiry in the past is not a bench");
}
