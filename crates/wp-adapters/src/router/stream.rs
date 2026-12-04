//! The streaming path, and the buffered fallback guard.
//!
//! Ported from `ProviderRouter.stream` plus `streamOnce`'s catch block. Two
//! invariants, and both were expensive:
//!
//! ## 1. Branch on `stream` BEFORE calling the provider
//!
//! Two routes awaited a full buffered `chat()` and then discarded it on the streaming
//! path. Every streamed request ran a silent full generation first ("stuck on
//! processing"), billed upstream **twice**, and wrote **two** `requests` rows so
//! Cost/Usage double-counted. So [`Router::stream`] never calls [`crate::Adapter::chat`]
//! — not once, not as a probe — and [`Router::stream_or_buffered`] calls it only after
//! the streaming pass has produced nothing at all.
//!
//! ## 2. The buffered fallback may only run while the caller received nothing
//!
//! A stream that broke halfway has already sent the caller part of an answer. Moving on
//! to the next account — or to `chat()` — regenerates from the beginning, so the client
//! receives the opening of the reply twice: two unrelated generations stitched into one
//! transcript. Measured shape: `"The capital of France is"` followed by `"The capital of
//! France is Paris."`. Once a chunk has gone out the failure is **reported**, not
//! papered over.
//!
//! Both layers exist because either alone is bypassed by the other: `streamOnce` tracks
//! `emitted` and rethrows, and the router refuses to continue. This module is the router
//! layer; [`crate::Adapter::stream`]'s items are the adapter layer.

use futures::Stream;
use std::pin::Pin;
use wp_types::{ChatResponse, FinishReason, StreamEvent};

use crate::adapter::{AdapterError, EventStream};
use crate::router::{order, RouteError, RouteRequest, Router};

/// A stream of normalized events, or the error that ended it.
pub type RouteStream<'a> = Pin<Box<dyn Stream<Item = Result<StreamEvent, RouteError>> + Send + 'a>>;

impl Router {
    /// Stream through the first account that can serve.
    ///
    /// Failover within this function is legal **only** before the first chunk leaves,
    /// which is what `emitted` tracks. Adapters that cannot stream are skipped, so the
    /// caller may still fall back to [`Router::route`].
    pub fn stream<'a>(&'a self, route: &'a RouteRequest<'a>) -> RouteStream<'a> {
        Box::pin(async_stream::stream! {
            let ordered = match self.plan(route) {
                Ok(ordered) => ordered,
                Err(error) => {
                    yield Err(error);
                    return;
                }
            };
            let mut last: Option<AdapterError> = None;
            for candidate in ordered {
                let Some(adapter) = self.adapter(candidate.provider()) else {
                    continue;
                };
                if !adapter.supports_stream() {
                    continue;
                }
                // Checked per account, not once: an abort can arrive while an earlier
                // attempt is running, and the next account must not be contacted for a
                // caller that is already gone.
                if route.context.is_cancelled() {
                    yield Err(RouteError::Aborted);
                    return;
                }
                route.observer.on_attempt(&candidate.account);
                let mut events = adapter.stream(route.request, &candidate.account, route.context);
                let mut failure: Option<AdapterError> = None;
                let mut delivered = false;
                while let Some(item) = futures::StreamExt::next(&mut events).await {
                    match item {
                        Ok(event) => {
                            delivered = true;
                            yield Ok(event);
                        }
                        Err(error) => {
                            failure = Some(error);
                            break;
                        }
                    }
                }
                let Some(error) = failure else {
                    // The account finished the stream. Nothing else may be contacted.
                    return;
                };
                if error.is_abort() || route.context.is_cancelled() {
                    // A cancellation is this account's fault in no sense, so it is not
                    // reported to the observer (which quarantines) and not failed over.
                    yield Err(RouteError::Aborted);
                    return;
                }
                route.observer.on_failure(&candidate.account, &error);
                if delivered {
                    /*
                     * Invariant 2, first half: the caller already has part of an answer.
                     * Restarting here regenerates from the top and the client sees the
                     * opening twice.
                     */
                    yield Err(RouteError::MidStream(error));
                    return;
                }
                last = Some(error);
            }
            yield Err(RouteError::exhausted(last));
        })
    }

    /// Stream, and fall back to a buffered call **only if nothing was delivered**.
    ///
    /// This is the shape every protocol route uses: it wants a stream, but a provider
    /// that cannot stream should still answer rather than fail.
    ///
    /// The buffered fallback emits the whole answer as one [`StreamEvent::Text`] and then
    /// a [`StreamEvent::Done`], which is what makes a caller able to tell the two paths
    /// apart: no first-token timestamp can be stamped on a response that arrived whole.
    pub fn stream_or_buffered<'a>(&'a self, route: &'a RouteRequest<'a>) -> RouteStream<'a> {
        Box::pin(async_stream::stream! {
            let mut emitted = false;
            let mut failure: Option<RouteError> = None;
            let mut events = self.stream(route);
            while let Some(item) = futures::StreamExt::next(&mut events).await {
                match item {
                    Ok(event) => {
                        emitted = true;
                        yield Ok(event);
                    }
                    Err(error) => {
                        failure = Some(error);
                        break;
                    }
                }
            }
            let Some(error) = failure else {
                return;
            };
            // A cancellation is checked BEFORE the fallback: the fallback re-runs the
            // request from the top, so without this an aborted stream would start a
            // fresh full generation for a caller that has already gone away. Cancelling
            // would cost more than waiting.
            if error.is_abort() || route.context.is_cancelled() {
                yield Err(RouteError::Aborted);
                return;
            }
            if emitted {
                // Invariant 2, second half. This is the layer that matters when the
                // adapter stream ended cleanly after one chunk and the *account* pool is
                // exhausted: a fallback here would append a second complete answer.
                yield Err(error);
                return;
            }
            match self.route(route).await {
                Ok(outcome) => {
                    for event in buffered_events(&outcome.response) {
                        yield Ok(event);
                    }
                }
                Err(fallback_error) => yield Err(fallback_error),
            }
        })
    }
}

/// The events a buffered response becomes.
///
/// `Done` is included so a caller that never saw a `Done` from the wire still gets one;
/// the framer downstream holds the latch that makes a duplicate harmless.
fn buffered_events(response: &ChatResponse) -> Vec<StreamEvent> {
    let mut events = vec![StreamEvent::Text {
        delta: response.content.clone(),
    }];
    if let Some(calls) = response.tool_calls.as_ref() {
        for (index, call) in calls.iter().enumerate() {
            events.push(StreamEvent::ToolCall {
                index: index as u32,
                id: Some(call.id.clone()),
                name: Some(call.name.clone()),
                arguments_delta: Some(call.arguments.clone()),
            });
        }
    }
    events.push(StreamEvent::Usage {
        usage: response.usage,
    });
    events.push(StreamEvent::Done {
        finish_reason: FinishReason::Stop,
        model: response.model.clone(),
        id: response.id.clone(),
        usage: Some(response.usage),
    });
    events
}

/// Drain a event stream into a vector, for tests and for the buffered-from-stream
/// adapters (Codex).
pub async fn collect(mut events: EventStream<'_>) -> Vec<Result<StreamEvent, AdapterError>> {
    let mut out = Vec::new();
    while let Some(item) = futures::StreamExt::next(&mut events).await {
        out.push(item);
    }
    out
}

/// Whether the pool can serve a stream at all.
///
/// Used by a caller deciding whether to attempt [`Router::stream`] or go straight to
/// [`Router::route`]; it consults no provider and performs no request.
pub fn any_streaming(router: &Router, accounts: &[crate::router::RoutingAccount]) -> bool {
    accounts.iter().any(|candidate| {
        router
            .adapter(candidate.provider())
            .is_some_and(|adapter| adapter.supports_stream())
    })
}

/// Re-export for the ordering helper the plan uses, so a caller does not need two
/// imports to reason about a pool.
pub use order::Cursors as OrderCursors;
