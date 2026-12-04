//! The streaming half of the generation path: frames out while the provider talks.
//!
//! Split from [`super`] at the 300-line budget along the seam the two paths already had.
//! Everything here is about *when* bytes leave the process, and that is a different
//! question from *whether* a provider is contacted.
//!
//! ## Why a channel and a task
//!
//! `axum::body::Body::from_stream` needs a `Stream`, and a request-sized stream written
//! with combinators is unreadable. A `tokio::sync::mpsc` channel gives two properties that
//! matter and are otherwise hard to state:
//!
//! - **The producer stops when the client hangs up.** Dropping the response body drops the
//!   receiver, so the next `send` fails and the driver returns — and because the provider
//!   stream is owned by the producer, dropping it aborts the upstream request.
//! - **Headers go out before the provider is contacted.** The `Response` is built before
//!   the first provider byte, which is the user-visible difference between a stream and a
//!   buffered turn that pretended to be one.
//!
//! ## The driver lives one level down
//!
//! [`super::agent::produce`] owns the event pump, because a tool-using turn repeats it:
//! ask, run the gateway's tools, ask again, all into the same response. This file owns the
//! channel, the task and the surface contract, and [`Surface::close`] is still written
//! exactly once, after the last round — and **never** for an aborted request, where nobody
//! is left to receive it.

use std::sync::Arc;

use axum::body::Bytes;
use axum::response::{IntoResponse, Response};
use futures::Stream;
use tokio::sync::mpsc;
use wp_features::agent::McpContext;
use wp_proto::{wire, Protocol};
use wp_stream::Cancellation;
use wp_types::{Caller, ChatRequest, StreamEvent};

use crate::state::AppState;

use super::super::common::set_header;
use super::Row;

/// One surface's framing, as callbacks.
///
/// A trait rather than an enum so each protocol module owns its own chunk shape and this
/// file never learns one. `open` runs before the first provider byte (a client keys its
/// assistant bubble off the opening frame) and `close` is the surface's terminator: `data:
/// [DONE]` for OpenAI, `message_stop` for Anthropic, nothing for Gemini and Ollama.
pub trait Surface: Send {
    /// Frames written before the provider is contacted.
    fn open(&mut self) -> Vec<Bytes>;

    /// Frames for one normalized event.
    fn render(&mut self, event: &StreamEvent) -> Vec<Bytes>;

    /// The protocol's terminator, written once.
    fn close(&mut self) -> Vec<Bytes>;

    /// Frames for a round the **agent loop continues**.
    ///
    /// Rendering that round's `done` would write a finish reason (`tool_calls`) saying
    /// the turn is over while the gateway is still running the tools, and a strict
    /// client stops reading exactly when the answer starts. The default writes nothing,
    /// which is what "no finish reason yet" looks like on the wire; a surface that must
    /// say something else overrides this.
    fn defer(&mut self) -> Vec<Bytes> {
        Vec::new()
    }
}

/// A cancellable body, so a dropped response stops the producer.
struct ChannelBody {
    rx: mpsc::Receiver<Bytes>,
}

impl Stream for ChannelBody {
    type Item = Result<Bytes, std::convert::Infallible>;

    fn poll_next(
        mut self: std::pin::Pin<&mut Self>,
        cx: &mut std::task::Context<'_>,
    ) -> std::task::Poll<Option<Self::Item>> {
        match self.rx.poll_recv(cx) {
            std::task::Poll::Ready(Some(bytes)) => std::task::Poll::Ready(Some(Ok(bytes))),
            std::task::Poll::Ready(None) => std::task::Poll::Ready(None),
            std::task::Poll::Pending => std::task::Poll::Pending,
        }
    }
}

/// One streamed generation, as a response that starts writing immediately.
///
/// `context` is `Some` only when the request asked for the gateway's tools; `None` runs
/// exactly one round, which is the shape every non-chat surface uses.
///
/// There is no `Meta` parameter: every surface takes the envelope id, model and creation
/// time in its **own constructor** (`OpenAi { id, model, created }`), because that is where
/// it is rendered. Threading the same three fields down here as well made them look used
/// from the finish path, and a parameter that only travels is a second source of truth that
/// nobody notices is wrong.
pub fn streaming<S>(
    state: Arc<AppState>,
    caller: Caller,
    request: ChatRequest,
    protocol: Protocol,
    cancellation: Cancellation,
    mut surface: S,
    context: Option<McpContext>,
) -> Response
where
    S: Surface + 'static,
{
    let (tx, rx) = mpsc::channel::<Bytes>(32);
    for frame in surface.open() {
        let _ = tx.try_send(frame);
    }
    let row = Row::new(&caller, &request.model, true);
    let turn = super::agent::Turn {
        protocol,
        cancellation,
        context: context.unwrap_or_default(),
    };
    tokio::spawn(async move {
        super::agent::produce(state, row, request, turn, surface, tx).await;
    });
    let mut response = axum::body::Body::from_stream(ChannelBody { rx }).into_response();
    for (name, value) in wire::streaming_headers(protocol) {
        set_header(&mut response, name, value);
    }
    // Trap 33: `Connection` is hop-by-hop. `streaming_headers` deliberately omits it, and
    // nothing here may add it back.
    response
}
