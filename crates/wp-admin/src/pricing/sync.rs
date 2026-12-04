//! When the price snapshot is refreshed, and — more importantly — when it is not.
//!
//! Ported from `apps/api/src/services/prices-scheduler.ts`.
//!
//! ## Why a stale snapshot is a correctness bug, not cosmetics
//!
//! [`super::super::catalog::build_model_catalog`] can only name and route a model
//! that has a price row, so a snapshot that predates an upstream addition makes that
//! model **invisible and unroutable**. Nothing else in the system refreshes it, and a
//! model added upstream with no local row is indistinguishable from a model that does
//! not exist. Two triggers exist for that reason: on boot (a fresh database has no
//! price rows at all, and therefore an empty routable catalogue) and on a timer (a
//! container runs for weeks).
//!
//! ## `interval = 0` disables the refresh AND its outbound calls
//!
//! The check happens **before** the source is touched, and the source is a
//! parameter rather than a hard-coded client precisely so that is testable: an
//! interval of 0 must not fetch "just to check". A scheduler that still called
//! models.dev on every tick with the refresh disabled would keep the outbound
//! traffic while the operator believed it was off.
//!
//! ## Failure never throws at a timer
//!
//! A failed fetch is [`crate::Error::Unavailable`] and the caller logs it and waits
//! for the next tick. Taking down a healthy server because models.dev was slow is
//! the wrong trade; a stale snapshot is the state the install was already in.

use chrono::NaiveDateTime;
use futures::future::BoxFuture;
use serde_json::Value;

use super::{parse_catalog, ParsedCatalog};
use crate::Error;

/// Where a models.dev payload comes from.
///
/// Injected so no test needs a socket, and so the "disabled means no call"
/// invariant can be asserted by counting calls rather than by trusting a comment.
pub trait CatalogSource {
    /// Fetch the whole payload.
    fn fetch(&self) -> BoxFuture<'_, Result<Value, Error>>;
}

/// What one refresh attempt did.
#[derive(Debug, Clone)]
pub enum Refresh {
    /// `prices.syncIntervalHours = 0`: nothing was fetched and nothing will be.
    Disabled,
    /// The snapshot is younger than the interval.
    NotDue {
        /// Its age, or `None` when no snapshot exists yet — which is counted as
        /// due, not as fresh.
        age_hours: Option<f64>,
    },
    /// A payload arrived and parsed. The caller stamps one `syncedAt` on all rows.
    Refreshed(Box<ParsedCatalog>),
}

/// How old the snapshot is, in hours; `None` when no row exists.
pub fn age_hours(last_synced: Option<NaiveDateTime>, now: NaiveDateTime) -> Option<f64> {
    let last = last_synced?;
    Some((now - last).num_milliseconds() as f64 / 3_600_000.0)
}

/// Whether the snapshot needs refreshing.
///
/// An empty table counts as stale: a fresh database must populate itself, or nothing
/// is routable at all.
pub fn is_stale(interval_hours: f64, last_synced: Option<NaiveDateTime>, now: NaiveDateTime) -> bool {
    match age_hours(last_synced, now) {
        None => true,
        Some(age) => age >= interval_hours,
    }
}

/// Refresh the snapshot if it has aged past `interval_hours`.
///
/// `interval_hours` comes from `prices.syncIntervalHours`, which the registry bounds
/// to `0 …= 720`. A negative or non-finite value is treated as disabled rather than
/// as "always stale": a malformed cadence must not turn into a fetch on every tick.
///
/// Generic in the source, and `?Sized`, so a caller holding an
/// `Arc<dyn CatalogSource + Send + Sync>` can pass `&*arc` and keep the `Send` the
/// `Arc` carries. With a plain `&dyn CatalogSource` parameter the auto traits are
/// erased at the coercion, the returned future stops being `Send`, and a caller that
/// spawned it into a `tokio` task fails to compile for a reason that has nothing to
/// do with this function.
pub async fn refresh_if_stale<S: CatalogSource + ?Sized>(
    source: &S,
    interval_hours: f64,
    last_synced: Option<NaiveDateTime>,
    now: NaiveDateTime,
) -> Result<Refresh, Error> {
    if !interval_hours.is_finite() || interval_hours <= 0.0 {
        return Ok(Refresh::Disabled);
    }
    let age = age_hours(last_synced, now);
    if !is_stale(interval_hours, last_synced, now) {
        return Ok(Refresh::NotDue { age_hours: age });
    }
    let payload = source.fetch().await?;
    Ok(Refresh::Refreshed(Box::new(parse_catalog(&payload))))
}

#[cfg(test)]
mod tests {
    use super::*;
    use chrono::NaiveDate;
    use serde_json::json;
    use std::cell::Cell;

    fn at(hours: i64) -> NaiveDateTime {
        NaiveDate::from_ymd_opt(2026, 3, 1)
            .expect("a real date")
            .and_hms_opt(0, 0, 0)
            .expect("a real time")
            + chrono::Duration::hours(hours)
    }

    struct CountingSource {
        calls: Cell<usize>,
        payload: Value,
    }

    impl CountingSource {
        fn new() -> Self {
            Self {
                calls: Cell::new(0),
                payload: json!({"openai": {"models": {"gpt-4o": {"name": "GPT-4o", "cost": {"input": 2.5, "output": 10.0}}}}}),
            }
        }

        fn calls(&self) -> usize {
            self.calls.get()
        }
    }

    impl CatalogSource for CountingSource {
        fn fetch(&self) -> BoxFuture<'_, Result<Value, Error>> {
            self.calls.set(self.calls.get() + 1);
            let payload = self.payload.clone();
            Box::pin(async move { Ok(payload) })
        }
    }

    struct FailingSource;

    impl CatalogSource for FailingSource {
        fn fetch(&self) -> BoxFuture<'_, Result<Value, Error>> {
            Box::pin(async move {
                Err(Error::Unavailable {
                    what: "models.dev responded 503".to_owned(),
                })
            })
        }
    }

    /// **The invariant.** `prices.syncIntervalHours = 0` disables the refresh *and
    /// its outbound calls*. The call counter is the assertion: a scheduler that
    /// fetched "just to check" would keep the traffic while the operator believed it
    /// was off.
    #[tokio::test]
    async fn a_zero_sync_interval_disables_the_refresh_and_its_outbound_calls() {
        let source = CountingSource::new();
        let result = refresh_if_stale(&source, 0.0, None, at(0))
            .await
            .expect("a disabled refresh is not a failure");
        assert!(matches!(result, Refresh::Disabled));
        assert_eq!(source.calls(), 0, "no HTTP may be attempted when the refresh is off");

        // Not even a non-finite cadence calls out.
        let negative = refresh_if_stale(&source, -1.0, None, at(0)).await.expect("disabled");
        assert!(matches!(negative, Refresh::Disabled));
        assert_eq!(source.calls(), 0);
    }

    /// A young snapshot is not refreshed, and an empty one always is: a fresh
    /// database has no rows and nothing would be routable.
    #[tokio::test]
    async fn an_empty_snapshot_is_stale_and_a_young_one_is_not() {
        let source = CountingSource::new();
        let fresh = refresh_if_stale(&source, 24.0, Some(at(0)), at(1)).await.expect("ok");
        assert!(matches!(fresh, Refresh::NotDue { age_hours: Some(age) } if (age - 1.0).abs() < 1e-9));
        assert_eq!(source.calls(), 0);

        let empty = refresh_if_stale(&source, 24.0, None, at(0)).await.expect("ok");
        match empty {
            Refresh::Refreshed(parsed) => {
                assert_eq!(parsed.rows.len(), 1, "openai and codex share one billing id");
                assert_eq!(parsed.rows[0].model, "gpt-4o");
            }
            other => panic!("expected a refresh, got {other:?}"),
        }
        assert_eq!(source.calls(), 1);
    }

    /// The staleness boundary is inclusive, and the age is measured from the newest
    /// row rather than from when this process started.
    #[test]
    fn staleness_is_measured_against_the_interval() {
        assert!(is_stale(24.0, Some(at(0)), at(24)));
        assert!(!is_stale(24.0, Some(at(0)), at(23)));
        assert_eq!(age_hours(None, at(0)), None);
        assert_eq!(age_hours(Some(at(0)), at(30)), Some(30.0));
    }

    /// A provider outage is an error the caller logs and retries on the next tick; it
    /// is not a panic and it does not stop the scheduler.
    #[tokio::test]
    async fn a_failure_to_fetch_is_reported_rather_than_fatal() {
        let err = refresh_if_stale(&FailingSource, 24.0, None, at(0))
            .await
            .expect_err("the fetch failed");
        assert_eq!(err.code(), "UPSTREAM_UNAVAILABLE");
        assert_eq!(err.status(), 502);
    }
}
