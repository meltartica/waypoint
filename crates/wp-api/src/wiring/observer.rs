//! The route observer that benches a dead credential.
//!
//! Split from `routing.rs` at the 300-line budget, along the seam that exists: that
//! file narrows a pool, this one is told when an attempt failed.
//!
//! The router is the **only** place that knows which account a failure belonged to — it
//! swallows the error and moves on, so by the time the caller sees anything the account
//! is gone. Quarantining a dead credential needs that identity and it cannot be
//! re-derived afterwards, which is why `RouteObserver` exists at all.
//!
//! ## Deterministic failures only
//!
//! `AGENTS.md` §11 trap 21: a bench is for a credential that is *deterministically* dead
//! (401/402/403/404, or a funds message), never 429 or 5xx. `bench_reason` is the single
//! predicate, so this file cannot drift from it.

use std::sync::{Arc, Mutex};

use chrono::{Duration, NaiveDateTime};
use wp_adapters::{AdapterError, RouteObserver};
use wp_admin::health::{bench_reason, BenchTable};
use wp_types::Account;

/// The observer that turns a deterministic failure into a bench.
///
/// The router is the only place that knows which account a failure belonged to — it
/// swallows the error and moves on — so this is the only way to bench one. A
/// cancellation is never reported as a failure, which is why `on_failure` cannot
/// bench for one.
pub struct BenchObserver {
    benches: Arc<Mutex<BenchTable>>,
    ttl: Duration,
    now: Arc<dyn Fn() -> NaiveDateTime + Send + Sync>,
}

impl BenchObserver {
    /// Build one over the shared table.
    pub fn new(
        benches: Arc<Mutex<BenchTable>>,
        ttl: Duration,
        now: Arc<dyn Fn() -> NaiveDateTime + Send + Sync>,
    ) -> Self {
        Self { benches, ttl, now }
    }
}

impl RouteObserver for BenchObserver {
    fn on_failure(&self, account: &Account, error: &AdapterError) {
        let message = error.to_string();
        let Some(reason) = bench_reason(error.status(), &message) else {
            // 429 and 5xx are transient: benching on them would empty the pool during
            // a provider's busy minute.
            return;
        };
        let now = (self.now)();
        if let Ok(mut benches) = self.benches.lock() {
            // The return value is "this is new information", so a burst of identical
            // failures logs one line rather than filling the log with one sentence.
            if benches.bench(&account.id, reason, self.ttl, now) {
                tracing::warn!(account = %account.id, reason = ?reason, "benched an account");
            }
        }
    }
}


#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use wp_types::ProviderName;

    fn now() -> NaiveDateTime {
        chrono::DateTime::from_timestamp(1_700_000_000, 0).expect("instant").naive_utc()
    }

    fn account(id: &str) -> Account {
        Account {
            id: id.to_owned(),
            created_by_user_id: None,
            provider: ProviderName::Openai,
            active: true,
            priority: None,
            last_used_at: None,
            created_at: "2026-01-01T00:00:00Z".to_owned(),
            api_key: Some("k".to_owned()),
            api_key_hash: None,
            oauth_code: None,
            access_token: None,
            refresh_token: None,
            token_expires_at: None,
            session_cookie: None,
            session_token: None,
            session_expires_at: None,
            org_id: None,
            nickname: None,
            endpoint: None,
            custom_headers: None,
        }
    }

    /// Transient failures never bench: 429 and 5xx are a busy provider, and benching
    /// on them empties the pool during one bad minute.
    #[test]
    fn only_deterministic_failures_bench() {
        let benches = Arc::new(Mutex::new(BenchTable::new()));
        let calls = Arc::new(AtomicUsize::new(0));
        let counter = calls.clone();
        let observer = BenchObserver::new(
            benches.clone(),
            Duration::seconds(60),
            Arc::new(move || {
                counter.fetch_add(1, Ordering::SeqCst);
                now()
            }),
        );
        let target = account("a1");

        observer.on_failure(
            &target,
            &AdapterError::Upstream {
                provider: ProviderName::Openai,
                status: 429,
                body: "slow down".to_owned(),
            },
        );
        observer.on_failure(
            &target,
            &AdapterError::Upstream {
                provider: ProviderName::Openai,
                status: 503,
                body: "unavailable".to_owned(),
            },
        );
        assert_eq!(calls.load(Ordering::SeqCst), 0, "transient failures are not benched");

        observer.on_failure(
            &target,
            &AdapterError::Upstream {
                provider: ProviderName::Openai,
                status: 401,
                body: "bad key".to_owned(),
            },
        );
        assert_eq!(calls.load(Ordering::SeqCst), 1);
        assert!(benches.lock().expect("lock").is_benched("a1", now()));
    }

}
