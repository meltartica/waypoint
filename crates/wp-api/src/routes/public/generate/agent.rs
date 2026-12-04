//! The agent loop, on both paths: ask, run the gateway's tools, ask again.
//!
//! Ported from the loop half of `services/provider.ts` plus `mcp-agent.ts`. The bound
//! ([`MAX_MCP_ROUNDS`]) and the classification live in `wp-features`; this file is the
//! part that needs a router, a usage row and a surface, so it belongs where those are.
//!
//! ## Two paths, one loop
//!
//! [`buffered`] hands the whole turn to
//! [`run_loop`](wp_features::agent::run_loop) and answers once the last round has a
//! reply. [`produce`] streams each round into the same response: a client watching a
//! tool-using turn sees the tool call, the result extension frame, then the answer that
//! followed it, in one stream.
//!
//! ## What must never reach the wire
//!
//! A round that the loop **continues** writes no finish reason
//! ([`Surface::defer`]). Rendering `finish_reason: "tool_calls"` there tells a client
//! the turn is over while the gateway is still working, and a strict client stops
//! reading exactly when the answer starts. The final round's own `done` carries the
//! reason, once.
//!
//! A gateway-executed call is **never** re-emitted as a `tool_call`: the adapter
//! already streamed the model's request, and a second one makes a client run the same
//! tool twice. The result travels as [`StreamEvent::ToolResult`], which each surface
//! renders as its own extension frame.
//!
//! ## Usage is every round summed
//!
//! N rounds are N billed generations. Recording only the last one makes a tool-using
//! turn look cheaper than it was by exactly the rounds that did the digging, so both
//! paths record the total and the round count as `upstream_attempts`.
//!
//! ## Where the pieces went
//!
//! [`round::pump`] is one provider call and its classification, [`progress::Progress`] is
//! what the turn accumulates, and this file is the decision between them. Each is under
//! the function budget on its own, which is why the split exists: the loop read as one
//! 161-line function whose middle was a borrow-block nobody could follow.

use std::sync::Arc;

use axum::body::Bytes;
use tokio::sync::mpsc;
use wp_adapters::router::RoutingAccount;
use wp_features::agent::{append_tool_exchange, partition_tool_calls, run_tool_calls};
use wp_features::agent::{McpContext, MAX_MCP_ROUNDS};
use wp_proto::Protocol;
use wp_stream::Cancellation;
use wp_types::{ChatRequest, StreamEvent};

use crate::state::AppState;

mod buffered;
mod calls;
mod progress;
mod round;

pub use buffered::buffered;
use buffered::offer;
use progress::Progress;
use round::{pump, send, Flow};

use super::stream::Surface;
use super::row::Report;
use super::{pool_for, served_provider, Failure, Row};

/// The facts about one turn that no round changes.
///
/// Bundled because they are produced by three different collaborators upstream (the
/// route builds the envelope, the request carries the cancellation, the route resolves the
/// tool surface) and passing them as five parameters made every signature read as a list
/// of unrelated words.
pub(super) struct Turn {
    /// Which protocol's error frame to write.
    pub protocol: Protocol,
    /// The client's disconnect signal.
    pub cancellation: Cancellation,
    /// The gateway-owned tool surface this turn may call.
    pub context: McpContext,
}

/// Drive the agent loop into `tx`, one streamed round after another.
///
/// Takes the place of the single pass `stream.rs` used to run: the same event pump, now
/// repeated while the model keeps asking for gateway-owned tools.
pub(super) async fn produce<S>(
    state: Arc<AppState>,
    mut row: Row,
    mut request: ChatRequest,
    turn: Turn,
    mut surface: S,
    tx: mpsc::Sender<Bytes>,
) where
    S: Surface + 'static,
{
    if turn.cancellation.is_cancelled() {
        row.failed(&state, &Failure::aborted()).await;
        return;
    }
    request.tools = offer(request.tools.clone(), &request, &turn.context);
    // `row.caller` rather than a parameter: the row is the one place a turn's authority is
    // written down, and taking it from anywhere else lets the two disagree.
    let caller = row.caller.clone();
    let (accounts, _skipped) = match pool_for(&state, &caller, &request.model).await {
        Ok(pool) => pool,
        Err(failure) => {
            fail_early(&state, &row, &tx, turn.protocol, &failure).await;
            return;
        }
    };
    let flow = Flow {
        state: &state,
        caller: &caller,
        accounts: &accounts,
        cancellation: &turn.cancellation,
        tx: &tx,
    };

    let mut progress = Progress::new(&request.model);
    for round in 1..=MAX_MCP_ROUNDS {
        let Some(ended) = pump(&flow, round, &request, &mut surface, &mut progress).await else {
            row.failed(&state, &Failure::aborted()).await;
            return;
        };
        progress.absorb(ended.usage);
        if let Some(failure) = ended.failure {
            if !failure.aborted {
                let frame = wp_proto::error::stream_error(turn.protocol, &failure.message);
                let _ = tx.send(frame).await;
            }
            row.failed(&state, &failure).await;
            return;
        }
        let Some(assembled) = ended.next_calls else {
            close_out(&state, &mut row, &progress, &accounts, &mut surface, &tx, u32::from(round)).await;
            return;
        };
        let partitioned = partition_tool_calls(&assembled);
        let results = run_tool_calls(state.features.tools.as_ref(), &partitioned.gateway).await;
        for result in &results {
            progress.mark_produced();
            let event = StreamEvent::ToolResult {
                id: result.call.id.clone(),
                name: result.call.name.clone(),
                ok: result.ok,
                content: result.content.clone(),
            };
            if !send(&tx, surface.render(&event)).await {
                row.failed(&state, &Failure::aborted()).await;
                return;
            }
        }
        request.messages = append_tool_exchange(&request.messages, &assembled, &results);
    }

    // The cap: the last round asked for another tool turn and there is none. The client
    // still gets its terminator, because the turn did produce an answer up to here.
    close_out(&state, &mut row, &progress, &accounts, &mut surface, &tx, MAX_MCP_ROUNDS.into()).await;
}

/// Terminate the stream and write the row, once, for every way a turn can end well.
async fn close_out<S: Surface>(
    state: &Arc<AppState>,
    row: &mut Row,
    progress: &Progress,
    accounts: &[RoutingAccount],
    surface: &mut S,
    tx: &mpsc::Sender<Bytes>,
    attempts: u32,
) {
    for frame in surface.close() {
        let _ = tx.send(frame).await;
    }
    let served = progress.served().to_owned();
    let provider = served_provider(accounts, &served);
    row.model = served;
    row.success(
        state,
        Report {
            provider,
            usage: progress.total(),
            ttft_ms: progress.ttft(),
            outcome: progress.outcome(),
            account_id: None,
            attempts: Some(attempts),
        },
    )
    .await;
}

/// A failure before any round ran: no provider was contacted, so no stream exists.
async fn fail_early(
    state: &AppState,
    row: &Row,
    tx: &mpsc::Sender<Bytes>,
    protocol: Protocol,
    failure: &Failure,
) {
    let frame = wp_proto::error::stream_error(protocol, &failure.message);
    let _ = tx.send(frame).await;
    row.failed(state, failure).await;
}
