//! SSE framing — the OpenAI, Anthropic, Responses and Gemini wire format.
//!
//! Three shapes, all of them the same grammar:
//!
//! ```text
//! data: {"...":1}\n\n                 one unnamed event
//! event: content_block_delta\n
//! data: {"...":1}\n\n                 one named event (Anthropic, Responses)
//! : keepalive\n\n                     a comment frame: every client ignores it
//! ```
//!
//! plus the OpenAI terminator `data: [DONE]\n\n`.
//!
//! Two header rules, both learned the hard way:
//!
//! - `X-Accel-Buffering: no` and `Cache-Control: no-cache` are how the origin asks
//!   a proxy not to buffer the response. Without them a stream arrives as one lump
//!   once the provider has finished.
//! - `Connection` is **never** set here. It is hop-by-hop: emitting
//!   `Connection: keep-alive` made nginx report "upstream prematurely closed
//!   connection" on long streams (client saw ECONNRESET) while the API logged 200.
//!   Direct-to-API calls were unaffected, which is what made it look like a
//!   provider bug.
//!
//! Ollama's NDJSON lives in [`crate::ndjson`] and must never be framed here.

use bytes::Bytes;
use wp_types::StreamEvent;

use crate::done::DoneGuard;
use crate::{Framer, StreamError};

/// SSE media type.
pub const CONTENT_TYPE: &str = "text/event-stream";

/// The unnamed-event prefix.
pub const DATA_PREFIX: &str = "data: ";

/// The OpenAI terminator, byte for byte.
pub const DONE_TERMINATOR: &str = "data: [DONE]\n\n";

/// Response headers every SSE stream must carry, in the order the routes set them.
///
/// `Connection` is absent by design; see the module doc.
pub fn headers() -> [(&'static str, &'static str); 3] {
    [
        ("Content-Type", CONTENT_TYPE),
        ("Cache-Control", "no-cache"),
        ("X-Accel-Buffering", "no"),
    ]
}

/// Frame one JSON payload as an unnamed event: `data: <json>\n\n`.
///
/// One allocation per frame: the buffer is sized up front and moved into
/// [`Bytes`] once.
pub fn data_frame(json: &str) -> Bytes {
    let mut out = String::with_capacity(DATA_PREFIX.len() + json.len() + 2);
    out.push_str(DATA_PREFIX);
    out.push_str(json);
    out.push_str("\n\n");
    Bytes::from(out)
}

/// Frame one JSON payload as a **named** event: `event: <name>\ndata: <json>\n\n`.
///
/// The Anthropic and Responses surfaces name every event (`content_block_delta`,
/// `output_text.delta`, `error`), so a client that switches on the event name
/// would otherwise receive nothing it recognises.
pub fn named_event_frame(name: &str, json: &str) -> Bytes {
    let mut out = String::with_capacity(name.len() + json.len() + 16);
    out.push_str("event: ");
    out.push_str(name);
    out.push('\n');
    out.push_str(DATA_PREFIX);
    out.push_str(json);
    out.push_str("\n\n");
    Bytes::from(out)
}

/// A comment frame, the only keepalive SSE has.
///
/// Clients ignore a line starting with `:`, so this holds a quiet connection open
/// (through a proxy whose idle timeout is shorter than the model's thinking time)
/// without polluting the event stream a client parses.
pub fn comment_frame(text: &str) -> Bytes {
    let mut out = String::with_capacity(text.len() + 4);
    out.push_str(": ");
    out.push_str(text);
    out.push_str("\n\n");
    Bytes::from(out)
}

/// The OpenAI terminator as static bytes: no allocation, and byte-identical to
/// the literal the routes used to inline.
pub fn terminator() -> Bytes {
    Bytes::from_static(DONE_TERMINATOR.as_bytes())
}

/// Frame a protocol error envelope for emission **mid-stream**.
///
/// Once the first byte is written the status line is committed, so a failure
/// after that point cannot be an HTTP status — it arrives as one more `data:`
/// frame whose body is the protocol's own error envelope (`protocol-errors.ts`
/// defines those; `wp-proto` builds them, and it sits above this crate).
pub fn error_frame(envelope: &serde_json::Value) -> Result<Bytes, StreamError> {
    Ok(data_frame(&serde_json::to_string(envelope)?))
}

/// The SSE framer.
///
/// Holds the two latches a stream cannot break: a duplicate `done` produces no
/// frame, and nothing at all follows the terminator. Both are silent failures on
/// the wire — the second close of a response is invisible to the client — which
/// is why they are guarded here rather than documented.
#[derive(Debug, Default)]
pub struct SseFramer {
    done: DoneGuard,
    terminated: bool,
}

impl SseFramer {
    /// A framer at the start of a stream.
    pub fn new() -> Self {
        Self::default()
    }

    /// Whether the terminator has already been framed.
    pub fn is_terminated(&self) -> bool {
        self.terminated
    }

    /// Frame one event as a **named** event (`event: <name>` then `data: …`).
    ///
    /// The Anthropic and Responses surfaces name every frame, so they need this
    /// rather than [`Framer::event`]. It goes through the same latch: an `error`
    /// frame or a `message_delta` after a `done` is still refused, and a second
    /// `done` still produces nothing.
    pub fn event_named<R>(
        &mut self,
        name: &str,
        event: &StreamEvent,
        render: R,
    ) -> Result<Option<Bytes>, StreamError>
    where
        R: FnOnce() -> Result<String, StreamError>,
    {
        if !self.gate(event) {
            return Ok(None);
        }
        Ok(Some(named_event_frame(name, &render()?)))
    }

    /// Decide whether `event` may be rendered at all. `false` for anything after
    /// the terminator, and for every `done` but the first.
    fn gate(&mut self, event: &StreamEvent) -> bool {
        if self.terminated {
            return false;
        }
        if matches!(event, StreamEvent::Done { .. }) && !self.done.claim() {
            tracing::debug!("second `done` event dropped before it was rendered");
            return false;
        }
        true
    }
}

impl Framer for SseFramer {
    fn event<R>(&mut self, event: &StreamEvent, render: R) -> Result<Option<Bytes>, StreamError>
    where
        R: FnOnce() -> Result<String, StreamError>,
    {
        if !self.gate(event) {
            return Ok(None);
        }
        Ok(Some(data_frame(&render()?)))
    }

    fn finish(&mut self) -> Option<Bytes> {
        if self.terminated {
            return None;
        }
        self.terminated = true;
        Some(terminator())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use wp_types::FinishReason;

    fn done() -> StreamEvent {
        StreamEvent::Done {
            finish_reason: FinishReason::Stop,
            model: "m".into(),
            id: "r1".into(),
            usage: None,
        }
    }

    fn text(delta: &str) -> StreamEvent {
        StreamEvent::Text {
            delta: delta.into(),
        }
    }

    /// Invariant: `done` is emitted exactly once. An adapter that emits its own
    /// `done` and a router that emits another must not close the caller's stream
    /// twice, because the second close is silent.
    #[test]
    fn a_duplicate_done_produces_no_second_frame() {
        let mut framer = SseFramer::new();
        let render = || Ok(r#"{"finishReason":"stop"}"#.to_string());
        assert!(framer.event(&done(), render).unwrap().is_some());
        assert!(framer.event(&done(), render).unwrap().is_none());
    }

    /// The named path (Anthropic, Responses) shares the latch: a named `done` is
    /// still emitted once, and nothing named follows the terminator.
    #[test]
    fn a_named_frame_respects_the_done_latch() {
        let mut framer = SseFramer::new();
        let first = framer
            .event_named("message_stop", &done(), || Ok(r#"{"type":"m"}"#.into()))
            .unwrap()
            .unwrap();
        assert!(first.starts_with(b"event: message_stop\ndata: "));
        assert!(framer
            .event_named("message_stop", &done(), || Ok("{}".into()))
            .unwrap()
            .is_none());
        framer.finish();
        assert!(framer
            .event_named("error", &text("late"), || Ok("{}".into()))
            .unwrap()
            .is_none());
    }

    /// Invariant: the terminator is written exactly once, even if `finish` is
    /// called twice and events arrive afterwards.
    #[test]
    fn the_terminator_is_written_exactly_once() {
        let mut framer = SseFramer::new();
        assert_eq!(framer.finish().unwrap(), terminator());
        assert!(framer.finish().is_none());
        assert!(framer
            .event(&text("late"), || Ok("{}".into()))
            .unwrap()
            .is_none());
    }

    /// Invariant: SSE always frames `data:`. A frame without it is not SSE and no
    /// SSE client will parse it.
    #[test]
    fn every_sse_frame_carries_a_data_line() {
        let mut framer = SseFramer::new();
        let mut frames: Vec<Bytes> = Vec::new();
        for event in [text("a"), text("b")] {
            frames.push(
                framer
                    .event(&event, || Ok(r#"{"x":1}"#.into()))
                    .unwrap()
                    .unwrap(),
            );
        }
        frames.push(framer.finish().unwrap());
        for frame in &frames {
            assert!(frame.starts_with(b"data: "), "frame: {frame:?}");
            assert!(frame.ends_with(b"\n\n"));
        }
        assert_eq!(frames.last().unwrap(), &terminator());
    }

    /// A named event is still `data:`-prefixed, one line later.
    #[test]
    fn a_named_event_puts_the_name_before_the_data_line() {
        let frame = named_event_frame("content_block_delta", r#"{"i":0}"#);
        assert_eq!(
            std::str::from_utf8(&frame).unwrap(),
            "event: content_block_delta\ndata: {\"i\":0}\n\n"
        );
    }

    /// The header rule, including the one header that must never appear.
    #[test]
    fn the_header_rule_asks_proxies_not_to_buffer_and_omits_connection() {
        let headers = headers();
        assert!(headers.contains(&("X-Accel-Buffering", "no")));
        assert!(headers.contains(&("Cache-Control", "no-cache")));
        assert!(headers.contains(&("Content-Type", "text/event-stream")));
        assert!(
            !headers
                .iter()
                .any(|(name, _)| name.eq_ignore_ascii_case("connection")),
            "Connection is hop-by-hop and must not be set by the origin"
        );
    }

    /// A comment frame is legal SSE and is ignored by clients; it must not be
    /// mistakable for an event.
    #[test]
    fn a_keepalive_is_a_comment_not_an_event() {
        let frame = comment_frame("keepalive");
        assert_eq!(std::str::from_utf8(&frame).unwrap(), ": keepalive\n\n");
        assert!(!frame.starts_with(b"data:"));
    }

    /// A mid-stream error travels as its protocol's own envelope, inside a data
    /// frame, because the status line is already committed.
    #[test]
    fn a_mid_stream_error_is_one_more_data_frame() {
        let envelope = serde_json::json!({"error": {"message": "boom", "type": "api_error"}});
        let frame = error_frame(&envelope).unwrap();
        assert!(frame.starts_with(b"data: "));
        assert!(frame.ends_with(b"\n\n"));
        assert!(String::from_utf8_lossy(&frame).contains("\"boom\""));
    }
}
