//! The buffered path: retry per account, then fail over, and never on an abort.
//!
//! Ported from `ProviderRouter.route` plus `routingObserver`. Three things it owns:
//!
//! - **Retry is per account, before failover.** Retrying the *pool* would re-offer a
//!   dead credential to every request; retrying the account is what makes a transient
//!   429 survivable without moving traffic.
//! - **The abort distinction.** A cancellation must not be retried, must not fail over,
//!   must not be counted as an attempt against the account that was mid-flight, and must
//!   not quarantine it. Every one of those turns "the user pressed Stop" into additional
//!   upstream work. In TS the distinction was three SDK spellings plus the signal; here
//!   it is [`AdapterError::Aborted`] plus the cancellation token.
//! - **Quarantine classification.** Only DETERMINISTIC failures bench an account
//!   (401/402/403/404, or a funds message) — never 429, never 5xx, and never the last
//!   usable account. A fully benched pool degrades to the previous behaviour instead of
//!   failing instantly.
//!
//! The status is carried out of every failure: the TS router discarded the error and
//! threw a generic message, so a 400/429/500 from a provider was never recorded anywhere
//! and the request row said `200 success` while a wasted call sat behind it.

use wp_types::{Account, ChatResponse};

use crate::adapter::{AdapterError, AdapterContext};
use crate::router::{RouteError, RouteRequest, Router};

/// What a successful buffered route produced.
#[derive(Debug, Clone)]
pub struct RouteOutcome {
    /// The generation.
    pub response: ChatResponse,
    /// Which account served it.
    pub account: Account,
    /// How many accounts were attempted, including the winner.
    ///
    /// Recorded on the request row as `upstream_attempts`: `> 1` means the gateway paid
    /// an upstream round trip it did not want.
    pub attempts: u32,
}

/// The upstream status a failure represents, when it has one.
///
/// Kept as a function because the TS version sniffed `.status`, `.statusCode` and
/// `.response.status` across three SDK shapes; here the status is a typed field and this
/// is only the "give me a number" accessor.
pub fn upstream_status(error: &AdapterError) -> Option<u16> {
    error.status()
}

/// Why an account should be benched, if it should.
///
/// Deterministic only. A 429 is the provider telling us to slow down, not that this
/// credential is dead; benching on it would take a healthy account out of rotation
/// exactly when the fleet is busiest. A 5xx is the provider's problem for the same reason.
pub fn classify_failure(error: &AdapterError) -> Option<&'static str> {
    match error.status()? {
        401 => Some("unauthorized"),
        402 | 403 => Some("forbidden"),
        404 => Some("not_found"),
        _ => None,
    }
}

impl Router {
    /// Route one buffered request through the account pool.
    pub async fn route(&self, route: &RouteRequest<'_>) -> Result<RouteOutcome, RouteError> {
        let ordered = self.plan(route)?;
        let mut last: Option<AdapterError> = None;
        let mut attempts: u32 = 0;
        for candidate in ordered {
            let Some(adapter) = self.adapter(candidate.provider()) else {
                continue;
            };
            // Checked per account: an abort can arrive while an earlier attempt runs.
            if route.context.is_cancelled() {
                return Err(RouteError::Aborted);
            }
            route.observer.on_attempt(&candidate.account);
            attempts += 1;
            let result = self
                .attempt(route, &adapter, &candidate.account)
                .await;
            match result {
                Ok(response) => {
                    return Ok(RouteOutcome {
                        response,
                        account: candidate.account,
                        attempts,
                    })
                }
                Err(error) => {
                    if error.is_abort() || route.context.is_cancelled() {
                        return Err(RouteError::Aborted);
                    }
                    // Remembered so the caller can record the real status: a bare
                    // "exhausted" message throws away the 400/429/500 that mattered.
                    route.observer.on_failure(&candidate.account, &error);
                    tracing::warn!(
                        provider = %candidate.provider(),
                        status = error.status(),
                        "provider attempt failed; moving on"
                    );
                    last = Some(error);
                }
            }
        }
        Err(RouteError::exhausted(last))
    }

    /// One account, retried by the policy.
    async fn attempt(
        &self,
        route: &RouteRequest<'_>,
        adapter: &std::sync::Arc<dyn crate::adapter::Adapter>,
        account: &Account,
    ) -> Result<ChatResponse, AdapterError> {
        let options = wp_core::BackoffOptions {
            max_retries: route.retry.max_retries,
            base_delay: route.retry.base_delay,
            max_delay: route.retry.max_delay,
            factor: 2.0,
            jitter: true,
            // The backoff sleeps are cancelled by a hang-up too: without this one
            // cancelled request still paid every retry's sleep.
            cancel: route.context.cancel_token(),
        };
        let context: &AdapterContext = route.context;
        wp_core::with_backoff(&options, || {
            adapter.chat(route.request, account, context)
        })
        .await
    }
}
