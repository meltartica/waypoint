//! NDJSON framing — Ollama's wire format, and only Ollama's.
//!
//! Ollama streams **newline-delimited JSON**: one complete JSON object per line,
//! terminated by `\n`, with no `data:` prefix and no `[DONE]` sentinel. The last
//! line is the one carrying `"done": true`. It is not a dialect of SSE and the two
//! are not interchangeable:
//!
//! - Ollama's client parses every line as JSON, so a `data: {…}` line is a parse
//!   error, not a frame it skips.
//! - An SSE client needs the `\n\n` event boundary and the `data:` prefix, so a
//!   bare JSON line leaves it waiting forever.
//!
//! That asymmetry is why the two framers are separate modules rather than one with
//! a flag, and why [`NdjsonFramer::finish`] deliberately emits **nothing**:
//! injecting `data: [DONE]` here would put SSE vocabulary on an NDJSON surface.

use bytes::Bytes;
use wp_types::StreamEvent;

use crate::done::DoneGuard;
use crate::{Framer, StreamError};

/// Ollama's media type.
pub const CONTENT_TYPE: &str = "application/x-ndjson";

/// Response headers an NDJSON stream must carry.
///
/// `X-Accel-Buffering: no` is a deliberate addition to what the TypeScript route
/// set: that route relied on nginx's `proxy_buffering off` in every API proxy
/// block (`AGENTS.md` §11.19), and buffering an NDJSON stream is exactly as fatal
/// as buffering an SSE one — the client sees nothing until the generation ends.
pub fn headers() -> [(&'static str, &'static str); 3] {
    [
        ("Content-Type", CONTENT_TYPE),
        ("Cache-Control", "no-cache"),
        ("X-Accel-Buffering", "no"),
    ]
}

/// Frame one JSON payload as a line: `<json>\n`.
///
/// One allocation: the buffer is sized up front and moved into [`Bytes`] once.
/// There is no trailing blank line — a second `\n` would be an empty line, which
/// Ollama's parser reads as a truncated event.
pub fn line_frame(json: &str) -> Bytes {
    let mut out = String::with_capacity(json.len() + 1);
    out.push_str(json);
    out.push('\n');
    Bytes::from(out)
}

/// Frame a mid-stream error.
///
/// Ollama's error shape is `{"error": "<message>"}` — a bare string, not the
/// nested object the other protocols use — and it is a legal line, so a client
/// mid-stream reads it as an event rather than a broken frame.
pub fn error_frame(message: &str) -> Result<Bytes, StreamError> {
    let body = serde_json::json!({ "error": message });
    Ok(line_frame(&serde_json::to_string(&body)?))
}

/// The NDJSON framer.
///
/// Holds one latch: a duplicate `done` produces no second terminal line. There is
/// no terminator to hold, because NDJSON has no sentinel — see the module doc.
#[derive(Debug, Default)]
pub struct NdjsonFramer {
    done: DoneGuard,
}

impl NdjsonFramer {
    /// A framer at the start of a stream.
    pub fn new() -> Self {
        Self::default()
    }
}

impl Framer for NdjsonFramer {
    fn event<R>(&mut self, event: &StreamEvent, render: R) -> Result<Option<Bytes>, StreamError>
    where
        R: FnOnce() -> Result<String, StreamError>,
    {
        if matches!(event, StreamEvent::Done { .. }) && !self.done.claim() {
            tracing::debug!("second `done` event dropped before it was rendered");
            return Ok(None);
        }
        Ok(Some(line_frame(&render()?)))
    }

    /// Nothing: an NDJSON stream ends when its `done: true` line is written.
    fn finish(&mut self) -> Option<Bytes> {
        None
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

    /// Invariant: SSE and NDJSON are not interchangeable. Not one byte of this
    /// stream's output may look like an SSE frame, terminator included.
    #[test]
    fn the_ndjson_framer_never_emits_an_sse_frame() {
        let mut framer = NdjsonFramer::new();
        let mut frames = Vec::new();
        for event in [text("hello"), text(" world"), done()] {
            let frame = framer
                .event(&event, || Ok(r#"{"message":{"content":"x"}}"#.into()))
                .unwrap()
                .unwrap();
            frames.push(frame);
        }
        frames.extend(framer.finish());
        let body = String::from_utf8(frames.concat()).unwrap();
        assert!(!body.contains("data:"), "SSE leaked into NDJSON: {body}");
        assert!(!body.contains("[DONE]"));
        assert!(!body.contains("\n\n"), "a blank line is a truncated event");
        for line in body.lines() {
            assert!(
                serde_json::from_str::<serde_json::Value>(line).is_ok(),
                "every line must be a complete JSON document: {line}"
            );
        }
    }

    /// A done line is one line, and a duplicated `done` adds no second one.
    #[test]
    fn a_duplicate_done_produces_no_second_terminal_line() {
        let mut framer = NdjsonFramer::new();
        let terminal = || Ok(r#"{"done":true}"#.into());
        assert!(framer.event(&done(), terminal).unwrap().is_some());
        assert!(framer.event(&done(), terminal).unwrap().is_none());
    }

    /// The terminal line is exactly one `\n`, never two.
    #[test]
    fn a_line_ends_with_exactly_one_newline() {
        let frame = line_frame(r#"{"a":1}"#);
        assert_eq!(std::str::from_utf8(&frame).unwrap(), "{\"a\":1}\n");
    }

    /// A mid-stream error is a legal line in Ollama's own error shape.
    #[test]
    fn a_mid_stream_error_is_one_json_line() {
        let frame = error_frame("upstream reset").unwrap();
        let line = std::str::from_utf8(&frame).unwrap();
        assert!(line.ends_with('\n'));
        let parsed: serde_json::Value = serde_json::from_str(line.trim_end()).unwrap();
        assert_eq!(parsed["error"], "upstream reset");
    }

    /// The header rule is Ollama's, not SSE's.
    #[test]
    fn the_header_rule_declares_ndjson_not_an_event_stream() {
        let headers = headers();
        assert!(headers.contains(&("Content-Type", "application/x-ndjson")));
        assert!(headers.contains(&("Cache-Control", "no-cache")));
        assert!(headers.contains(&("X-Accel-Buffering", "no")));
        assert!(!headers
            .iter()
            .any(|(_, value)| value.contains("event-stream")));
    }
}
