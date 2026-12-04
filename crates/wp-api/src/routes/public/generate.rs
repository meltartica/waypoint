//! **The one generation path.** Every protocol surface goes through here.
//!
//! Ported from the middle of `apps/api/src/services/provider.ts` plus the orchestration
//! each of the five route files repeated. It exists as one module for the same reason
//! `recordRequest` is one function: the two call paths differ in exactly one place, and
//! having them in one file is what stops them drifting.
//!
//! ## The invariants this module owns
//!
//! 1. **Branch on `stream` BEFORE contacting a provider.** [`buffered`] only ever calls
//!    [`Router::route`]; [`stream`](crate::routes::public::generate::stream::streaming)
//!    only ever calls `Router::stream`. A streamed request therefore makes **zero**
//!    buffered adapter calls and writes exactly **one** usage row. The TS bug was
//!    structural — `chat()` was awaited *before* `if (stream)` — so the fix is expressed
//!    as a call graph a reader can check, not as a comment.
//! 2. **`ttft_ms` is stamped on the first non-empty text delta and left NULL on the
//!    buffered path.** It is the only proof a provider actually streamed: a buffered call
//!    that returns the whole answer at once looks identical to a stream on the wire and is
//!    indistinguishable in every other column.
//! 4. **A client disconnect stops the work.** The cancellation flag is checked before the
//!    first byte and between every event; a request that arrives already cancelled records
//!    `client_abort` / **499** and contacts nobody.
//!
//! ## Cancellation, without a token type in this crate
//!
//! `wp-adapters` threads a `CancellationToken` through `AdapterContext` and `wp-api` does
//! not depend on `tokio-util`, so this module cannot mint one. That is not a functional
//! gap: dropping the provider stream drops the adapter's own response future and the HTTP
//! connection with it, which is how cancellation reaches an upstream request in Rust. The
//! [`Cancellation`] flag adds the two things a drop cannot — an answer of **499
//! `client_abort`** for a request that was already gone, and a stop between frames.

pub mod agent;
pub mod row;
pub mod stream;

pub use row::{Report, Row};

use std::sync::Arc;

use chrono::NaiveDateTime;
use wp_adapters::router::{RouteRequest, RoutingAccount};
use wp_adapters::{AdapterContext, RetryPolicy, RouteError};
use wp_db::models::request::StreamOutcome;
use wp_types::{Caller, ChatRequest, ChatResponse, ProviderName};

use crate::error::ApiError;
use crate::state::AppState;
use crate::wiring::routing::prepare_pool;

use super::common::{protocol_error, CallerError};

/// What a surface has to know about the reply before any work starts.
#[derive(Debug, Clone)]
pub struct Meta {
    /// The gateway's response id, e.g. `chatcmpl-1700000000000`.
    pub id: String,
    /// The model the caller asked for. Every frame echoes it; the *served* model is
    /// reported on the terminal event.
    pub model: String,
    /// Unix seconds.
    pub created: i64,
}

/// Why one generation produced nothing.
#[derive(Debug, Clone)]
pub struct Failure {
    /// The HTTP status the surface should carry.
    pub status: u16,
    /// A stable machine code for the OpenAI envelope's `code` field.
    pub code: &'static str,
    /// The sentence the client sees, already free of values.
    pub message: String,
    /// True when the caller had already gone: recorded as 499 / `client_abort`.
    pub aborted: bool,
}

impl Failure {
    /// From a routing error, keeping its documented status.
    pub fn from_route(err: &RouteError) -> Self {
        let aborted = err.is_abort();
        Self {
            status: err.status(),
            code: if aborted { "client_abort" } else { "provider_error" },
            message: err.to_string(),
            aborted,
        }
    }

    /// The caller disconnected.
    pub fn aborted() -> Self {
        Self {
            status: 499,
            code: "client_abort",
            message: "The client disconnected.".to_owned(),
            aborted: true,
        }
    }

    /// The gateway could not complete a turn it had already started.
    ///
    /// A 502: the request was well formed and nothing about it is the caller's to fix,
    /// which is also what a tool-using turn reports when its executor gives up.
    pub fn upstream(message: String) -> Self {
        Self {
            status: 502,
            code: "upstream_error",
            message,
            aborted: false,
        }
    }

    /// No candidate account at all, which is a 503 rather than a 500.
    fn no_accounts(message: String) -> Self {
        Self {
            status: 503,
            code: "no_accounts",
            message,
            aborted: false,
        }
    }

    /// The refusal, in `protocol`'s envelope.
    pub fn render(&self, protocol: wp_proto::Protocol) -> axum::response::Response {
        protocol_error(protocol, self.status, &self.message, self.code)
    }
}

impl From<CallerError> for Failure {
    fn from(err: CallerError) -> Self {
        Self {
            status: err.status,
            code: err.code,
            message: err.message,
            aborted: false,
        }
    }
}

impl From<Failure> for ApiError {
    fn from(failure: Failure) -> Self {
        ApiError::new(failure.status, failure.code, failure.message)
    }
}

/// The candidate pool for one request, narrowed in the documented order.
///
/// `tenantScope → capableAccounts → quarantine` — [`prepare_pool`] owns that order and its
/// doc comment says why quarantine comes last (trap 35: the capable filter can return the
/// full pool, which would let a benched account straight back in).
pub async fn pool_for(
    state: &AppState,
    caller: &Caller,
    model: &str,
) -> Result<(Vec<RoutingAccount>, usize), Failure> {
    let raw = state.providers.pool.accounts(caller.tenant_id.as_deref()).await;
    if raw.is_empty() {
        return Err(Failure::no_accounts("No active accounts are configured.".to_owned()));
    }
    let now: NaiveDateTime = chrono::Local::now().naive_local();
    let prepared = {
        // The guard is released before any await: a `MutexGuard` held across one makes the
        // future non-`Send`, and the router awaits.
        let mut benches = state
            .admin
            .benches
            .lock()
            .unwrap_or_else(|poison| poison.into_inner());
        prepare_pool(&raw, model, &mut benches, now)
    };
    if prepared.usable.is_empty() {
        return Err(Failure::no_accounts(format!("No account can serve {model}.")));
    }
    Ok((prepared.usable, prepared.skipped))
}

/// The provider that served `model`, inferred from the pool the router chose from.
///
/// A stream reports no provider on the wire — no protocol's chunk carries one — so the row
/// needs the answer from somewhere. `/models` narrowing means the capable pool usually has
/// exactly one candidate per model; when several do, the first is recorded, which is what
/// the round-robin cursor would have picked anyway on an empty cursor.
pub fn served_provider(accounts: &[RoutingAccount], model: &str) -> ProviderName {
    accounts
        .iter()
        .find(|account| account.claims(model))
        .or_else(|| accounts.first())
        .map_or(ProviderName::Openai, |account| account.account.provider)
}

/// The routing chain every public surface uses.
///
/// `round_robin` is `wp-types`' default and this is not the place to second-guess it: real
/// data is mixed, and defaulting to `priority` would quietly reorder production traffic.
fn chain() -> wp_types::FallbackChain {
    wp_types::FallbackChain {
        strategy: wp_types::RoutingStrategy::RoundRobin,
        providers: Vec::new(),
    }
}


/// Build the router's view of one request.
pub fn route_request<'a>(
    state: &'a AppState,
    request: &'a ChatRequest,
    accounts: &'a [RoutingAccount],
    context: &'a AdapterContext,
    chain: &'a wp_types::FallbackChain,
) -> RouteRequest<'a> {
    RouteRequest {
        request,
        accounts,
        chain,
        context,
        observer: state.providers.observer.as_ref(),
        retry: RetryPolicy::default(),
        // Empty: no surface asks for a native provider, so the strategy is left alone.
        native: &[],
    }
}

/// An [`AdapterContext`] scoped to the caller, so OpenCode's conversation id is per person.
pub fn adapter_context(caller: &Caller) -> AdapterContext {
    AdapterContext::scoped(caller.user_id.clone())
}

/// One **buffered** generation.
///
/// Never called on a streaming request — the route branches first, and `streaming` is the
/// only alternative. That is invariant 1, expressed as a call graph.
pub async fn buffered(
    state: &Arc<AppState>,
    caller: &Caller,
    request: &ChatRequest,
    cancellation: &wp_stream::Cancellation,
) -> Result<(ChatResponse, Vec<RoutingAccount>), Failure> {
    let mut row = Row::new(caller, &request.model, false);
    // Invariant 4, the buffered half: a request whose client is already gone is recorded as
    // `client_abort` / 499 and contacts nobody. The TS version ran the whole generation and
    // only noticed at write time, which cost a full upstream bill for a dead socket.
    if cancellation.is_cancelled() {
        let failure = Failure::aborted();
        row.failed(state, &failure).await;
        return Err(failure);
    }
    let (accounts, _skipped) = pool_for(state, caller, &request.model).await?;
    let context = adapter_context(caller);
    let chain = chain();
    let route = route_request(state, request, &accounts, &context, &chain);
    match state.providers.router.route(&route).await {
        Ok(result) => {
            row.model = result.response.model.clone();
            // Invariant 2: a buffered turn has no first delta, so TTFT stays NULL.
            row.success(
                state,
                Report {
                    provider: result.response.provider,
                    usage: result.response.usage,
                    ttft_ms: None,
                    outcome: StreamOutcome::Buffered,
                    account_id: Some(result.account.id.clone()),
                    attempts: Some(result.attempts),
                },
            )
            .await;
            Ok((result.response, accounts))
        }
        Err(err) => {
            let failure = Failure::from_route(&err);
            row.failed(state, &failure).await;
            Err(failure)
        }
    }
}

#[cfg(test)]
mod tests;
