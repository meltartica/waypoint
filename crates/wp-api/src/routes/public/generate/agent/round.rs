//! One streamed round: ask, pump the events out, decide whether to continue.
//!
//! Split from [`super::produce`] at the 300-line and 80-line budgets. One round is one
//! provider call plus the classification of what came back, and that is a unit worth
//! naming: the loop above it only decides what to do with the answer.
//!
//! ## Why the round ends before the caller touches `request`
//!
//! The provider stream borrows the request it was built from, so the tool exchange cannot
//! be appended inside this function. [`Round::next_calls`] carries the decision out, and
//! `produce` appends once the borrow is over.

use std::sync::Arc;

use axum::body::Bytes;
use tokio::sync::mpsc;
use wp_adapters::router::RoutingAccount;
use wp_features::agent::{partition_tool_calls, MAX_MCP_ROUNDS};
use wp_stream::Cancellation;
use wp_types::{Caller, ChatRequest, StreamEvent, TokenUsage, ToolCall};

use crate::state::AppState;

use super::super::stream::Surface;
use super::super::{
    adapter_context, chain, route_request, Failure,
};
use super::calls::CallAccumulator;
use super::progress::Progress;

/// What the loop needs to run a round that no round changes.
pub(super) struct Flow<'a> {
    /// The application state, for the router.
    pub state: &'a Arc<AppState>,
    /// Who the turn is billed to, for adapter context.
    pub caller: &'a Caller,
    /// The narrowed account pool this turn may use.
    pub accounts: &'a [RoutingAccount],
    /// Client disconnect, checked between events.
    pub cancellation: &'a Cancellation,
    /// Where frames go.
    pub tx: &'a mpsc::Sender<Bytes>,
}

/// How one round ended.
pub(super) struct Round {
    /// This round's usage, which the turn sums.
    pub usage: TokenUsage,
    /// Set when the model asked for a gateway-owned tool and another round may run.
    pub next_calls: Option<Vec<ToolCall>>,
    /// Set when the round failed or the client left.
    pub failure: Option<Failure>,
}

/// Pump one round into `surface` and `tx`.
///
/// Returns `None` when nobody is reading any more: the caller records an abort and stops.
/// Every other ending is a [`Round`], including a provider error, because the caller's
/// error frame and usage row are the same two steps whatever went wrong.
pub(super) async fn pump<S: Surface>(
    flow: &Flow<'_>,
    round: u8,
    request: &ChatRequest,
    surface: &mut S,
    progress: &mut Progress,
) -> Option<Round> {
    let context = adapter_context(flow.caller);
    let chain = chain();
    let route = route_request(flow.state, request, flow.accounts, &context, &chain);
    let mut events = flow.state.providers.router.stream(&route);
    let mut calls = CallAccumulator::default();
    let mut usage = TokenUsage::default();
    let mut next_calls: Option<Vec<ToolCall>> = None;
    let mut failure: Option<Failure> = None;

    while let Some(item) = futures::StreamExt::next(&mut events).await {
        if flow.cancellation.is_cancelled() {
            failure = Some(Failure::aborted());
            break;
        }
        let event = match item {
            Ok(event) => event,
            Err(err) => {
                failure = Some(Failure::from_route(&err));
                break;
            }
        };
        if let StreamEvent::Usage { usage: reported } = &event {
            usage = *reported;
        }
        if let StreamEvent::Done {
            usage: reported, ..
        } = &event
        {
            if let Some(reported) = reported {
                usage = *reported;
            }
            next_calls = continue_or_stop(&calls, round);
        }
        if let StreamEvent::ToolCall {
            index,
            id,
            name,
            arguments_delta,
        } = &event
        {
            calls.push(
                *index,
                id.as_deref(),
                name.as_deref(),
                arguments_delta.as_deref(),
            );
        }
        progress.observe(&event);
        // A continued round writes no finish reason; the final one writes its own.
        let frames = if next_calls.is_some() && matches!(&event, StreamEvent::Done { .. }) {
            surface.defer()
        } else {
            surface.render(&event)
        };
        if !send(flow.tx, frames).await {
            return None;
        }
    }

    Some(Round {
        usage,
        next_calls,
        failure,
    })
}

/// Is this round the answer, or one more prompt for the gateway to answer first?
///
/// `None` means "this turn is over": either the model asked for nothing, or it asked on the
/// last permitted round and the cap is what ends the turn.
fn continue_or_stop(calls: &CallAccumulator, round: u8) -> Option<Vec<ToolCall>> {
    let assembled = calls.finish();
    let partitioned = partition_tool_calls(&assembled);
    let gateway = !partitioned.gateway.is_empty();
    (gateway && round < MAX_MCP_ROUNDS).then_some(assembled)
}

/// Write frames, or report that nobody is reading any more.
pub(super) async fn send(tx: &mpsc::Sender<Bytes>, frames: Vec<Bytes>) -> bool {
    for frame in frames {
        if tx.send(frame).await.is_err() {
            return false;
        }
    }
    true
}
