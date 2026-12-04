//! Framing: the only place that turns a normalized [`StreamEvent`] into bytes.
//!
//! Ported from `apps/api/src/services/stream-response.ts` (the writer guard) and
//! the framing half of the five protocol routes. Two responsibilities live here
//! and nowhere else:
//!
//! - **Framing.** A protocol module renders its own payload (its chunk shape is
//!   its business); this crate wraps that rendering into `data: <json>\n\n` for
//!   SSE or `<json>\n` for NDJSON. Keeping the two framers in separate modules is
//!   deliberate: an SSE frame on the Ollama surface is a client-visible protocol
//!   violation, not a cosmetic difference.
//! - **Writing to a client that may already be gone.** [`GuardedWriter`] checks
//!   cancellation *before* a frame is built and swallows the sink's error when
//!   the stream was cancelled between the check and the write.
//!
//! Every invariant this crate owns is encoded as a test named after it. The
//! expensive ones are `done`-exactly-once, no-work-when-cancelled, tool-call
//! fragments concatenating by `index`, results keeping the model's original
//! order, gateway tools never being re-emitted as `tool_call`, and SSE versus
//! NDJSON never being interchangeable.
//!
//! Mid-stream failures have no status line left to send — the response is
//! already committed once the first byte is written — so they travel as one more
//! frame in whatever envelope the protocol defines (`protocol-errors.ts`). The
//! envelope is built by `wp-proto`, which sits *above* this crate in the
//! dependency graph, so [`sse::error_frame`] and [`ndjson::error_frame`] accept
//! an already-built body and only own the framing.

#![deny(missing_docs)]
#![forbid(unsafe_code)]

pub mod accumulator;
pub mod done;
pub mod event;
pub mod ndjson;
pub mod sse;

#[cfg(test)]
mod test_sink;

use bytes::Bytes;
use futures::Stream;
use wp_types::StreamEvent;

pub use accumulator::{
    gateway_results, ordered_results, CompleteToolCall, ToolCallAccumulator, ToolOutcome,
};
pub use done::{swallow_duplicate_done, DoneGuard};
pub use event::{pump, Cancellation, FrameSink, GuardedWriter, SinkError, WriteOutcome};
pub use ndjson::NdjsonFramer;
pub use sse::SseFramer;

/// Crate name, so the wiring crate can assert it linked the intended artifact.
pub const CRATE: &str = "wp-stream";

/// Everything that can go wrong while framing.
///
/// Note what is **not** here: cancellation. A client hanging up is not a failure
/// of this crate — see [`WriteOutcome::Cancelled`] — so it has no error variant to
/// be accidentally reported through.
#[derive(Debug, thiserror::Error)]
pub enum StreamError {
    /// The payload could not be rendered to JSON.
    #[error("could not encode a frame: {0}")]
    Encode(#[from] serde_json::Error),
    /// The sink failed for a reason that is **not** cancellation. A stream that
    /// was cancelled reports [`SinkError::Cancelled`] instead, or is caught by
    /// the writer's own check, and never reaches this variant.
    #[error("stream sink failed: {0}")]
    Sink(String),
}

/// One wire format's framing rules.
///
/// Implemented by [`SseFramer`] and [`NdjsonFramer`]; a protocol module supplies
/// the payload rendering so this crate never learns a chunk shape.
pub trait Framer {
    /// Frame one event.
    ///
    /// `render` is a callback rather than a finished string on purpose: a frame
    /// the framer is going to drop (a duplicate `done`, or anything after the
    /// terminator) must not be built at all, for the same reason a cancelled
    /// writer must not build one.
    ///
    /// `Ok(None)` means "this event produced no bytes".
    fn event<R>(&mut self, event: &StreamEvent, render: R) -> Result<Option<Bytes>, StreamError>
    where
        R: FnOnce() -> Result<String, StreamError>;

    /// The protocol's terminal bytes, at most once per stream.
    fn finish(&mut self) -> Option<Bytes>;
}

/// Turn a stream of normalized events into framed bytes.
///
/// The event stream is the normalized vocabulary; the framer decides the wire
/// format; `render` is the protocol's own payload shape. Because the framer
/// holds the `done` latch, an adapter that emits two terminal events still
/// produces one terminator — which is why this function and not the route is
/// trusted with it.
pub fn frame_stream<S, F, R>(
    events: S,
    mut framer: F,
    mut render: R,
) -> impl Stream<Item = Result<Bytes, StreamError>> + Send
where
    S: Stream<Item = StreamEvent> + Send,
    F: Framer + Send,
    R: FnMut(&StreamEvent) -> Result<String, StreamError> + Send,
{
    async_stream::stream! {
        futures::pin_mut!(events);
        while let Some(event) = futures::StreamExt::next(&mut events).await {
            match framer.event(&event, || render(&event)) {
                Ok(Some(frame)) => yield Ok(frame),
                Ok(None) => {}
                Err(error) => {
                    yield Err(error);
                    return;
                }
            }
        }
        if let Some(frame) = framer.finish() {
            yield Ok(frame);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::test_sink::{Behaviour, RecordingSink};

    fn text(delta: &str) -> StreamEvent {
        StreamEvent::Text {
            delta: delta.into(),
        }
    }

    fn done() -> StreamEvent {
        StreamEvent::Done {
            finish_reason: wp_types::FinishReason::Stop,
            model: "m".into(),
            id: "r1".into(),
            usage: None,
        }
    }

    /// The whole path — events in, bytes out, two terminal events in the middle.
    #[test]
    fn a_duplicated_done_produces_one_terminator_end_to_end() {
        use std::sync::atomic::{AtomicUsize, Ordering};

        let events = futures::stream::iter(vec![text("hi"), done(), done()]);
        let rendered = AtomicUsize::new(0);
        let frames = frame_stream(events, SseFramer::new(), |event| {
            rendered.fetch_add(1, Ordering::Relaxed);
            serde_json::to_string(event).map_err(StreamError::from)
        });
        let bytes = futures::executor::block_on(futures::StreamExt::collect::<Vec<_>>(frames))
            .into_iter()
            .collect::<Result<Vec<_>, _>>()
            .unwrap();
        let body = String::from_utf8(bytes.concat()).unwrap();
        assert_eq!(body.matches("data: [DONE]\n\n").count(), 1);
        // The duplicate `done` was never even rendered: the framer said no first.
        assert_eq!(rendered.load(Ordering::Relaxed), 2);
    }

    /// A pre-cancelled writer builds nothing, writes nothing, and reports nothing.
    #[test]
    fn pumping_into_a_cancelled_writer_does_no_work() {
        let cancellation = Cancellation::new();
        cancellation.cancel();
        let mut writer = GuardedWriter::new(RecordingSink::accepting(), cancellation.clone());
        let events = futures::stream::iter(vec![text("hi"), done()]);
        let frames = frame_stream(events, SseFramer::new(), |event| {
            serde_json::to_string(event).map_err(StreamError::from)
        });
        let written = futures::executor::block_on(pump(frames, &mut writer)).unwrap();
        assert_eq!(written, 0);
        assert!(writer.sink().frames.is_empty());
    }

    /// A sink that accepts frames and then reports cancellation mid-stream stops
    /// the pump instead of erroring out of it.
    #[test]
    fn a_sink_that_reports_cancellation_ends_the_pump_cleanly() {
        let cancellation = Cancellation::new();
        let sink = RecordingSink::with(Behaviour::CancelThenFault, cancellation.clone());
        let mut writer = GuardedWriter::new(sink, cancellation);
        let events = futures::stream::iter(vec![text("a"), text("b"), text("c")]);
        let frames = frame_stream(events, SseFramer::new(), |event| {
            serde_json::to_string(event).map_err(StreamError::from)
        });
        let written = futures::executor::block_on(pump(frames, &mut writer)).unwrap();
        assert_eq!(written, 0);
    }
}
