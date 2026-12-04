//! The router: who may serve a request, in what order, and what happens when they
//! fail.
//!
//! Ported from `packages/adapters/src/router.ts` plus the orchestration in
//! `apps/api/src/services/{provider,routing}.ts`. Three responsibilities, one file
//! each:
//!
//! - [`capable`] narrows the pool to accounts that claim the model. A **filter**, and
//!   never a reorder.
//! - [`order`] applies the routing strategy and the provider allow-list.
//! - [`retry`] and [`stream`] are the two call paths, and they differ in exactly one
//!   place: a stream must branch on `stream` **before** contacting a provider, and its
//!   failover is only legal while the caller has received nothing.
//!
//! ## The rules this module exists to keep
//!
//! 1. **`capable_accounts` is rotation-invariant.** Without it a request paid for
//!    every wrong provider first: measured codex 400 → opencode_zen 403 → mistral 400
//!    → groq 404, with `maxRetries: 2` and 500/1000ms backoff, was ~10s before the
//!    working provider was contacted. Because that delay precedes the stream opening,
//!    it presented as "thinking only appears when the reply is done".
//! 2. **Branch on `stream` before calling the provider, and the buffered fallback may
//!    only run while the caller received nothing.** A route that awaited a full
//!    buffered `chat()` and discarded it billed upstream twice and wrote two request
//!    rows.
//! 3. **An abort is a cancellation, not a provider failure**: it neither retries nor
//!    fails over and never quarantines an account.
//! 4. **`auto_resolve` is expressed as `Account.priority` levels**, never as array
//!    order, because `round_robin` rotates and destroys array order.
//! 5. **`priority` is opt-in; the default is `round_robin`.** Real data is mixed, so
//!    defaulting to `priority` would have quietly reordered production traffic.
//! 6. **A provider-named task routes only through that provider, with no fallback.**
//!    "Run this on Anthropic" must fail loudly.
//!
//! Each is a test named after it in `tests/router_invariants.rs`.

pub mod capable;
pub mod order;
pub mod retry;
pub mod stream;

pub use capable::{capable_accounts, RoutingAccount};
pub use order::{order_accounts, plan_with_native, Cursors, RoutingPlan};
pub use retry::{classify_failure, upstream_status, RouteOutcome};
pub use stream::RouteStream;

use std::collections::HashMap;
use std::sync::Arc;
use std::time::Duration;

use wp_types::{Account, ChatRequest, FallbackChain, ProviderName};

use crate::adapter::{Adapter, AdapterContext, AdapterError};
use crate::http::{Clock, SystemClock};

/// What happens to an account's attempt, observed by the caller.
///
/// The router is the only place that knows which account a failure belonged to — it
/// swallows the error and moves on, so by the time the caller sees anything the
/// account is gone. Quarantining a dead credential needs that identity, and it cannot
/// be re-derived afterwards.
///
/// Optional and absent by default, because routing must work with no observer.
pub trait RouteObserver: Send + Sync {
    /// Called just before an account is attempted.
    fn on_attempt(&self, _account: &Account) {}

    /// Called after an account's attempt failed, before the router moves on.
    ///
    /// **Never** called for a cancellation: the account did nothing wrong.
    fn on_failure(&self, _account: &Account, _error: &AdapterError) {}
}

/// An observer that does nothing.
#[derive(Debug, Clone, Copy, Default)]
pub struct NullObserver;

impl RouteObserver for NullObserver {}

/// How many times one account is retried, and how long between tries.
#[derive(Debug, Clone, Copy)]
pub struct RetryPolicy {
    /// Retries **after** the first attempt, so the total is `max_retries + 1`.
    pub max_retries: u32,
    /// The first wait; doubled per attempt.
    pub base_delay: Duration,
    /// Ceiling after jitter.
    pub max_delay: Duration,
}

impl Default for RetryPolicy {
    fn default() -> Self {
        // The TS routing settings' default, which is what the measured ~10s came
        // from: 2 retries on each of four wrong providers.
        Self {
            max_retries: 2,
            base_delay: Duration::from_millis(500),
            max_delay: Duration::from_secs(10),
        }
    }
}

impl RetryPolicy {
    /// A policy with no retries, for a caller that must never pay twice.
    pub fn none() -> Self {
        Self {
            max_retries: 0,
            ..Self::default()
        }
    }
}

/// Everything one routing decision needs.
///
/// One struct rather than six parameters, and it is what makes the two call paths
/// (`route` and `stream`) take exactly the same inputs — so a streamed request cannot
/// quietly differ from a buffered one.
pub struct RouteRequest<'a> {
    /// The normalized request.
    pub request: &'a ChatRequest,
    /// The candidate pool, already tenant- and capability-filtered.
    pub accounts: &'a [RoutingAccount],
    /// The caller's strategy and provider allow-list.
    pub chain: &'a FallbackChain,
    /// Cancellation and the caller scope.
    pub context: &'a AdapterContext,
    /// Who to tell about attempts and failures.
    pub observer: &'a dyn RouteObserver,
    /// Retry policy for the buffered path.
    pub retry: RetryPolicy,
    /// Providers the requested model is native to, for `auto_resolve`.
    ///
    /// Empty means the caller did not ask, and the strategy is left alone.
    pub native: &'a [ProviderName],
}

/// Why a route produced nothing.
#[derive(Debug, Clone, thiserror::Error)]
pub enum RouteError {
    /// The caller hung up. Not a provider failure: no retry, no failover, no
    /// quarantine.
    #[error("request aborted by the caller")]
    Aborted,
    /// The pool was empty before routing even started.
    #[error("no active accounts configured")]
    NoAccounts,
    /// The caller's provider allow-list admits nothing in the pool.
    ///
    /// An emptied pool is an error, never a silent widening: widening is what made
    /// the control decorative.
    #[error("this key is restricted to {requested}, and none of those providers can serve this model")]
    ConnectionNotAllowed {
        /// The providers the caller allowed.
        requested: String,
    },
    /// A provider in the pool has no registered adapter.
    #[error("no adapter is registered for {0}")]
    NoAdapter(ProviderName),
    /// Every account failed. Carries the last provider error, because a bare
    /// "exhausted" message throws away the 400/429/500 that mattered.
    #[error("all providers in the fallback chain are exhausted{}", .last.as_ref().map(|e| format!(": {e}")).unwrap_or_default())]
    Exhausted {
        /// The last provider failure.
        last: Option<AdapterError>,
        /// The status the caller should see.
        status: u16,
    },
    /// A mid-stream failure, propagated because the caller already has part of the
    /// answer.
    #[error("{0}")]
    MidStream(#[from] AdapterError),
}

impl RouteError {
    /// Build the exhausted error, deriving the status from the last failure.
    pub fn exhausted(last: Option<AdapterError>) -> Self {
        let status = last.as_ref().and_then(AdapterError::status).unwrap_or(502);
        Self::Exhausted { last, status }
    }

    /// True for a cancellation.
    pub fn is_abort(&self) -> bool {
        match self {
            RouteError::Aborted => true,
            RouteError::MidStream(error) => error.is_abort(),
            _ => false,
        }
    }

    /// The status the caller's protocol envelope should carry.
    pub fn status(&self) -> u16 {
        match self {
            RouteError::Aborted => 499,
            RouteError::NoAccounts | RouteError::NoAdapter(_) => 503,
            RouteError::ConnectionNotAllowed { .. } => 403,
            RouteError::Exhausted { status, .. } => *status,
            RouteError::MidStream(error) => error.status().unwrap_or(502),
        }
    }
}

/// The router: adapters by provider, plus the round-robin cursors.
pub struct Router {
    adapters: HashMap<ProviderName, Arc<dyn Adapter>>,
    cursors: Cursors,
    clock: Arc<dyn Clock>,
}

impl Router {
    /// Build it from adapters.
    pub fn new(adapters: HashMap<ProviderName, Arc<dyn Adapter>>, clock: Arc<dyn Clock>) -> Self {
        Self {
            adapters,
            cursors: Cursors::new(),
            clock,
        }
    }

    /// Build it from a registry, which is what boot does.
    pub fn from_registry(registry: &crate::registry::Registry) -> Self {
        Self::new(registry.adapters().clone(), Arc::new(SystemClock))
    }

    /// Build it from a registry with a specific clock, for tests.
    pub fn from_registry_with_clock(
        registry: &crate::registry::Registry,
        clock: Arc<dyn Clock>,
    ) -> Self {
        Self::new(registry.adapters().clone(), clock)
    }

    /// The adapter for one provider.
    pub fn adapter(&self, provider: ProviderName) -> Option<Arc<dyn Adapter>> {
        self.adapters.get(&provider).cloned()
    }

    /// Every registered provider.
    pub fn providers(&self) -> Vec<ProviderName> {
        self.adapters.keys().copied().collect()
    }

    /// The clock, for a caller that needs the same latency source.
    pub fn clock(&self) -> &Arc<dyn Clock> {
        &self.clock
    }

    /// Filter, express `auto_resolve`, then order.
    ///
    /// The three steps are in this order on purpose: `capable_accounts` can return the
    /// FULL pool, so anything that narrowed first would be undone by it; and the
    /// allow-list must refuse before a strategy can rotate a forbidden provider to the
    /// front.
    fn plan(&self, route: &RouteRequest<'_>) -> Result<Vec<RoutingAccount>, RouteError> {
        if route.accounts.is_empty() {
            return Err(RouteError::NoAccounts);
        }
        let allowed = order::filter_providers(route.accounts, route.chain)?;
        let plan = order::plan_with_native(allowed, route.native, route.chain.strategy);
        Ok(order::order_accounts(
            &plan.accounts,
            plan.strategy,
            &self.cursors,
        ))
    }
}

/// Shared fixtures for this module's unit tests.
///
/// One `Account` literal at a time gets unreadable fast: it has eighteen fields and the
/// tests only care about two of them.
#[cfg(test)]
pub(crate) mod tests_support {
    use super::RoutingAccount;
    use std::collections::BTreeMap;
    use wp_types::{Account, ProviderName};

    /// A live account for `provider`.
    pub fn account(id: &str, provider: ProviderName) -> Account {
        Account {
            id: id.to_owned(),
            created_by_user_id: None,
            provider,
            active: true,
            priority: None,
            last_used_at: None,
            created_at: "2026-01-01T00:00:00Z".to_owned(),
            api_key: Some(format!("key-{id}")),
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
            custom_headers: None::<BTreeMap<String, String>>,
        }
    }

    /// An account paired with the models it claims.
    pub fn routed(id: &str, provider: ProviderName, models: &[&str]) -> RoutingAccount {
        RoutingAccount::new(
            account(id, provider),
            models.iter().map(|model| (*model).to_owned()).collect(),
        )
    }
}
