//! Tests for spend evaluation: the documented TTL and the cache direction.

use super::*;
use std::sync::atomic::{AtomicUsize, Ordering};

struct StagedSource {
    calls: AtomicUsize,
    values: Vec<f64>,
}

impl StagedSource {
    fn new(values: &[f64]) -> Self {
        Self {
            calls: AtomicUsize::new(0),
            values: values.to_vec(),
        }
    }

    fn calls(&self) -> usize {
        self.calls.load(Ordering::SeqCst)
    }
}

impl SpendSource for StagedSource {
    fn spend(
        &self,
        _scope: BudgetScope,
        _id: Option<&str>,
        _start: NaiveDateTime,
    ) -> BoxFuture<'_, Result<f64, Error>> {
        let index = self.calls().min(self.values.len() - 1);
        let value = self.values[index];
        self.calls.fetch_add(1, Ordering::SeqCst);
        Box::pin(async move { Ok(value) })
    }
}

struct FailingSource;

impl SpendSource for FailingSource {
    fn spend(
        &self,
        _scope: BudgetScope,
        _id: Option<&str>,
        _start: NaiveDateTime,
    ) -> BoxFuture<'_, Result<f64, Error>> {
        Box::pin(async move {
            Err(Error::Unavailable {
                what: "the usage sum timed out".to_owned(),
            })
        })
    }
}

fn at(seconds: i64) -> NaiveDateTime {
    chrono::NaiveDate::from_ymd_opt(2026, 3, 15)
        .expect("a real date")
        .and_hms_opt(12, 0, 0)
        .expect("a real time")
        + Duration::seconds(seconds)
}

fn budget(limit: f64) -> Budget {
    Budget {
        limit_usd: limit,
        period: BudgetPeriod::Month,
        action: BudgetAction::Block,
    }
}

fn spec(limit: f64, now: NaiveDateTime) -> Evaluation<'static> {
    Evaluation {
        scope: BudgetScope::Key,
        id: Some("k1"),
        label: Some("build agent"),
        budget: budget(limit),
        now,
    }
}

/// **The invariant.** Spend is cached for the documented ten seconds and the cache
/// may **overshoot** a limit (it never sees spend it has not read yet) but never
/// undershoots (it never reports more than was spent). The TTL is the accuracy
/// ceiling, which is why it is a named constant the UI quotes.
#[tokio::test]
async fn spend_is_cached_for_ten_seconds_and_may_only_overshoot() {
    assert_eq!(BUDGET_CACHE_TTL_SECS, 10);
    assert_eq!(SpendCache::documented().ttl(), Duration::seconds(10));

    let source = StagedSource::new(&[5.0, 6.0, 7.0]);
    let mut cache = SpendCache::documented();

    // First read inside the TTL: the source is asked once.
    let first = cache
        .spend(&source, BudgetScope::Key, Some("k1"), at(0), at(0))
        .await
        .expect("spend");
    assert_eq!(first, 5.0);
    assert_eq!(source.calls(), 1);

    // Nine seconds later the cached 5.0 is reused: the true figure has grown, so
    // the cap may overshoot. It cannot undershoot — the cached figure is a figure
    // that was true.
    let within = cache
        .spend(&source, BudgetScope::Key, Some("k1"), at(0), at(9))
        .await
        .expect("spend");
    assert_eq!(within, 5.0);
    assert_eq!(source.calls(), 1, "the TTL is the accuracy ceiling, not a hint");

    // Past the TTL the source is asked again.
    let after = cache
        .spend(&source, BudgetScope::Key, Some("k1"), at(0), at(11))
        .await
        .expect("spend");
    assert_eq!(after, 6.0);
    assert_eq!(source.calls(), 2);

    // A different scope and a different window are separate entries.
    let _ = cache
        .spend(&source, BudgetScope::User, Some("u1"), at(0), at(11))
        .await
        .expect("spend");
    let _ = cache
        .spend(&source, BudgetScope::Key, Some("k1"), at(86_400), at(11))
        .await
        .expect("spend");
    assert_eq!(source.calls(), 4, "scope and period start are part of the key");
    cache.invalidate();
    assert!(cache.is_empty());
}

/// A cap is exceeded at the limit, not above it, and `is_blocking` needs both the
/// breach and the `block` action.
#[tokio::test]
async fn a_cap_is_reached_at_the_limit_and_only_block_blocks() {
    let exact = StagedSource::new(&[20.0]);
    let mut cache = SpendCache::documented();
    let status = evaluate(&spec(20.0, at(0)), &exact, &mut cache)
        .await
        .expect("evaluate");
    assert!(status.exceeded, "a cap of $20 is spent at $20");
    assert_eq!(status.fraction, 1.0);
    assert!(is_blocking(&status));
    assert_eq!(status.period_start, at(-1_252_800), "midnight on the first of the month");
    assert_eq!(
        status.resets_at,
        Some(at(-1_252_800) + Duration::days(31)),
        "the first of the next month"
    );

    let under = StagedSource::new(&[19.99]);
    let mut cache = SpendCache::documented();
    let status = evaluate(&spec(20.0, at(0)), &under, &mut cache)
        .await
        .expect("evaluate");
    assert!(!status.exceeded);
    assert_eq!(status.fraction, 19.99 / 20.0);

    let warned = StagedSource::new(&[40.0]);
    let mut cache = SpendCache::documented();
    let mut warning = spec(20.0, at(0));
    warning.budget.action = BudgetAction::Warn;
    let status = evaluate(&warning, &warned, &mut cache)
        .await
        .expect("evaluate");
    assert!(status.exceeded);
    assert!(!is_blocking(&status), "warn reports, it does not refuse");
}

/// A spend query that cannot answer is an error the caller surfaces; it is not a
/// silent zero, which would read as "nothing spent" and let the cap through.
#[tokio::test]
async fn a_failed_spend_query_is_not_a_zero() {
    let mut cache = SpendCache::documented();
    let err = evaluate(&spec(20.0, at(0)), &FailingSource, &mut cache)
        .await
        .expect_err("the sum failed");
    assert_eq!(err.code(), "UPSTREAM_UNAVAILABLE");
    assert!(cache.is_empty(), "a failure is not cached");
}
