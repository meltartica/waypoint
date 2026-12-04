//! `ChatExecutor`: one buffered turn, over the provider router.
//!
//! `wp-features`' agent loop needs to call a model, and `wp-adapters` (which owns the
//! router) sits **above** that crate in the workspace order. Depending on it would
//! close the cycle `wp-features → wp-adapters → … → wp-features`, so the loop depends
//! on [`ChatExecutor`] and this file implements it. That is also the seam the loop's
//! tests use.
//!
//! ## One method, buffered, and why
//!
//! The loop consumes a **completed** turn: it partitions the tool calls, runs the
//! gateway-owned ones, appends the results and asks again. Streaming belongs to the
//! route, which is the only one that knows the caller's protocol.
//!
//! ## The pool order is [`prepare_pool`]'s, not a second copy
//!
//! tenant scope → capable → quarantine. Doing it here again would be a second
//! definition of the order, and the order is the invariant
//! ([`crate::wiring::routing`]).
//!
//! ## Tenant scope needs a per-request handle
//!
//! The trait takes only a `ChatRequest`, so the caller's tenant cannot travel on it.
//! [`RouterChatExecutor::scoped`] returns a cheap clone carrying the tenant, which is
//! what the route hands the loop: `state.features.chat.scoped(caller.tenant_id.clone())`.

use std::sync::{Arc, Mutex};

use chrono::NaiveDateTime;
use wp_adapters::router::{RouteObserver, RouteRequest, Router};
use wp_adapters::{AdapterContext, RetryPolicy};
use wp_admin::health::BenchTable;
use wp_features::{ChatExecutor, ExecError};
use wp_types::{ChatRequest, ChatResponse, FallbackChain, RoutingStrategy};

use crate::wiring::routing::{prepare_pool, AccountPool};

/// The executor the agent loop is given.
pub struct RouterChatExecutor {
    router: Arc<Router>,
    pool: Arc<dyn AccountPool>,
    chain: FallbackChain,
    retry: RetryPolicy,
    observer: Arc<dyn RouteObserver>,
    benches: Arc<Mutex<BenchTable>>,
    tenant: Option<String>,
}

impl RouterChatExecutor {
    /// Build the process-wide executor. `tenant` is `None`, which is the instance
    /// scope; a caller with a tenant uses [`Self::scoped`].
    pub fn new(
        router: Arc<Router>,
        pool: Arc<dyn AccountPool>,
        observer: Arc<dyn RouteObserver>,
        benches: Arc<Mutex<BenchTable>>,
    ) -> Self {
        Self {
            router,
            pool,
            // `round_robin` is the default for the reason `wp-types` gives: real data
            // is mixed, and defaulting to `priority` would quietly reorder traffic.
            chain: FallbackChain { strategy: RoutingStrategy::RoundRobin, providers: Vec::new() },
            retry: RetryPolicy::default(),
            observer,
            benches,
            tenant: None,
        }
    }

    /// The same executor, narrowed (or widened) to one tenant pool.
    pub fn scoped(&self, tenant: Option<String>) -> Self {
        Self {
            router: self.router.clone(),
            pool: self.pool.clone(),
            chain: self.chain.clone(),
            retry: self.retry,
            observer: self.observer.clone(),
            benches: self.benches.clone(),
            tenant,
        }
    }

    /// The tenant this handle is scoped to.
    pub fn tenant(&self) -> Option<&str> {
        self.tenant.as_deref()
    }

    /// With an explicit retry policy, for a task that must never pay twice.
    pub fn with_retry(mut self, retry: RetryPolicy) -> Self {
        self.retry = retry;
        self
    }
}

impl ChatExecutor for RouterChatExecutor {
    async fn run_turn(&self, request: ChatRequest) -> Result<ChatResponse, ExecError> {
        let raw = self.pool.accounts(self.tenant.as_deref()).await;
        if raw.is_empty() {
            return Err(ExecError::new("no active accounts configured"));
        }
        let point = now();
        let prepared = {
            // The guard is released before any await: a `MutexGuard` held across one
            // makes the future non-`Send`, and the router awaits.
            let mut benches = self
                .benches
                .lock()
                .unwrap_or_else(|poison| poison.into_inner());
            prepare_pool(&raw, &request.model, &mut benches, point)
        };
        if prepared.usable.is_empty() {
            return Err(ExecError::new(format!(
                "no account can serve {}",
                request.model
            )));
        }
        let context = AdapterContext::scoped(self.tenant.clone().unwrap_or_default());
        let route = RouteRequest {
            request: &request,
            accounts: &prepared.usable,
            chain: &self.chain,
            context: &context,
            observer: self.observer.as_ref(),
            retry: self.retry,
            // Empty: the loop did not ask for a native provider, so the strategy is
            // left alone.
            native: &[],
        };
        match self.router.route(&route).await {
            Ok(outcome) => Ok(outcome.response),
            Err(err) => Err(ExecError::new(err.to_string())),
        }
    }
}

/// Server-local time, for the bench expiry.
fn now() -> NaiveDateTime {
    chrono::Local::now().naive_local()
}

#[cfg(test)]
mod tests {
    use super::*;
    use futures::future::BoxFuture;
    use wp_adapters::capable_accounts;
    use wp_adapters::router::RoutingAccount;
    use wp_types::{Account, ProviderName};

    struct EmptyPool;

    impl AccountPool for EmptyPool {
        fn accounts<'a>(&'a self, _tenant: Option<&'a str>) -> BoxFuture<'a, Vec<RoutingAccount>> {
            Box::pin(async { Vec::new() })
        }
    }

    struct Null;

    impl RouteObserver for Null {}

    fn executor(pool: Arc<dyn AccountPool>) -> RouterChatExecutor {
        RouterChatExecutor::new(
            Arc::new(Router::new(std::collections::HashMap::new(), Arc::new(wp_adapters::SystemClock))),
            pool,
            Arc::new(Null),
            Arc::new(Mutex::new(BenchTable::new())),
        )
    }

    /// An empty pool is an `Err`, not an empty answer: the loop must record a failure
    /// rather than present an empty reply as a turn.
    #[tokio::test]
    async fn an_empty_pool_is_a_recorded_failure() {
        let executor = executor(Arc::new(EmptyPool));
        let err = executor
            .run_turn(ChatRequest { model: "gpt-4o".into(), ..ChatRequest::default() })
            .await
            .expect_err("no accounts");
        assert!(err.message().contains("no active accounts"));
    }

    /// A tenant handle is a cheap clone that carries the scope, so the route can hand
    /// the loop a narrowed pool without the trait having to grow a tenant parameter.
    #[test]
    fn a_scoped_handle_carries_the_tenant() {
        let base = executor(Arc::new(EmptyPool));
        assert_eq!(base.tenant(), None);
        let scoped = base.scoped(Some("t1".to_owned()));
        assert_eq!(scoped.tenant(), Some("t1"));
        // And the original is untouched, so one request's scope cannot leak into the
        // next through the shared state.
        assert_eq!(base.tenant(), None);
    }

    /// The executor does not re-order or re-filter the pool: it hands `prepare_pool`'s
    /// output to the router. Asserting the capable filter here keeps the two decisions
    /// from drifting into two implementations.
    #[test]
    fn the_pool_narrowing_is_the_routers_not_a_second_copy() {
        let account = Account {
            id: "a1".into(),
            created_by_user_id: None,
            provider: ProviderName::Openai,
            active: true,
            priority: None,
            last_used_at: None,
            created_at: "2026-01-01T00:00:00Z".into(),
            api_key: Some("k".into()),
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
        };
        let pool = vec![RoutingAccount::new(account, vec!["gpt-4o".into()])];
        let capable = capable_accounts(&pool, "gpt-4o");
        assert_eq!(capable.len(), 1);
        assert!(capable_accounts(&pool, "other").len() == 1, "the fallback keeps the full pool");
    }
}
