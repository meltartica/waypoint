//! Incremental SSE and NDJSON parsing.
//!
//! Two grammars, both newline-delimited, both parsed **as bytes arrive**:
//!
//! ```text
//! data: {"...":1}\n\n              SSE: an unnamed event
//! event: x\ndata: {...}\n\n        SSE: a named event (Anthropic, Responses)
//! : keepalive\n\n                  SSE: a comment, ignored by every client
//! {"...":1}\n                      NDJSON: one document per line
//! ```
//!
//! ## Why incremental, and why byte-level
//!
//! Buffering the whole body first is the bug this exists to prevent: the answer
//! arrives as one lump after the model has finished, which reads as "stuck on
//! processing". So the parser is fed chunks and returns whatever complete frames
//! they contained.
//!
//! Splitting happens on **bytes**, not on a decoded string. A multi-byte character
//! can be split across two reads, and decoding each chunk independently corrupts
//! it; a frame always ends at a newline, and a newline is never part of a
//! multi-byte sequence, so splitting first and decoding per frame is correct. That
//! also means a partial frame at the end of a chunk is carried, not lost.
//!
//! ## What is deliberately *not* fatal
//!
//! A frame whose payload is not JSON is skipped rather than ending the stream. The
//! web-API surface sends bare newlines and `: ping` keepalives; treating either as
//! a parse failure would turn a working provider into an empty answer.

use futures::Stream;
use std::pin::Pin;

use crate::adapter::AdapterError;
use crate::http::ByteStream;

/// One SSE frame.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SseEvent {
    /// The `event:` name, when the server sent one.
    pub event: Option<String>,
    /// The `data:` payload, with multi-line data joined by a newline.
    pub data: String,
}

/// An incremental SSE parser.
#[derive(Debug, Default)]
pub struct SseParser {
    buffer: Vec<u8>,
}

impl SseParser {
    /// A parser at the start of a stream.
    pub fn new() -> Self {
        Self::default()
    }

    /// Feed one chunk, returning every frame it completed.
    pub fn push(&mut self, chunk: &[u8]) -> Vec<SseEvent> {
        self.buffer.extend_from_slice(chunk);
        let mut events = Vec::new();
        while let Some(end) = find_frame_end(&self.buffer) {
            // `drain` keeps whatever came after the separator: that is the next
            // frame's beginning, not garbage.
            let frame: Vec<u8> = self.buffer.drain(..end).collect();
            if let Some(event) = parse_frame(&frame) {
                events.push(event);
            }
        }
        events
    }

    /// Flush a final frame that arrived without its separator.
    ///
    /// Some endpoints close the connection straight after the last `data:` line.
    /// Dropping that frame loses the answer's tail, which looks like truncation.
    pub fn finish(&mut self) -> Vec<SseEvent> {
        if self.buffer.iter().all(u8::is_ascii_whitespace) {
            self.buffer.clear();
            return Vec::new();
        }
        let frame = std::mem::take(&mut self.buffer);
        parse_frame(&frame).into_iter().collect()
    }

    /// Whether nothing is buffered.
    pub fn is_empty(&self) -> bool {
        self.buffer.is_empty()
    }
}

/// Where the next complete frame ends, separator included.
fn find_frame_end(buffer: &[u8]) -> Option<usize> {
    buffer
        .windows(2)
        .position(|window| window == b"\n\n")
        .map(|at| at + 2)
        .or_else(|| {
            buffer
                .windows(4)
                .position(|window| window == b"\r\n\r\n")
                .map(|at| at + 4)
        })
}

/// Turn one frame's bytes into an event, if it has any data.
fn parse_frame(frame: &[u8]) -> Option<SseEvent> {
    let text = String::from_utf8_lossy(frame);
    let mut event = None;
    let mut data: Vec<&str> = Vec::new();
    for line in text.lines() {
        let line = line.trim_end_matches('\r');
        if line.is_empty() || line.starts_with(':') {
            continue;
        }
        if let Some(name) = line.strip_prefix("event:") {
            event = Some(name.trim().to_owned());
            continue;
        }
        if let Some(payload) = line.strip_prefix("data:") {
            data.push(payload.strip_prefix(' ').unwrap_or(payload));
        }
    }
    if data.is_empty() {
        return None;
    }
    Some(SseEvent {
        event,
        data: data.join("\n"),
    })
}

/// An incremental NDJSON (or bare newline-delimited) parser.
#[derive(Debug, Default)]
pub struct LineParser {
    buffer: Vec<u8>,
}

impl LineParser {
    /// A parser at the start of a stream.
    pub fn new() -> Self {
        Self::default()
    }

    /// Feed one chunk, returning every complete line it contained.
    pub fn push(&mut self, chunk: &[u8]) -> Vec<String> {
        self.buffer.extend_from_slice(chunk);
        let mut lines = Vec::new();
        while let Some(at) = self.buffer.iter().position(|byte| *byte == b'\n') {
            let line: Vec<u8> = self.buffer.drain(..=at).collect();
            let text = String::from_utf8_lossy(&line);
            let trimmed = text.trim();
            if !trimmed.is_empty() {
                lines.push(trimmed.to_owned());
            }
        }
        lines
    }

    /// Anything left after the last newline.
    pub fn finish(&mut self) -> Option<String> {
        let rest = std::mem::take(&mut self.buffer);
        let text = String::from_utf8_lossy(&rest).trim().to_owned();
        if text.is_empty() {
            None
        } else {
            Some(text)
        }
    }
}

/// Drive a byte stream into SSE events.
///
/// A `[DONE]` sentinel is *not* filtered here: the OpenAI surface ends with it and
/// the adapters that expect it check for it, because a frame that a parser silently
/// eats is a frame a caller cannot distinguish from a truncated stream.
pub fn sse_events(
    stream: ByteStream,
    provider: wp_types::ProviderName,
) -> Pin<Box<dyn Stream<Item = Result<SseEvent, AdapterError>> + Send>> {
    Box::pin(async_stream::stream! {
        use futures::StreamExt;
        let mut parser = SseParser::new();
        futures::pin_mut!(stream);
        while let Some(chunk) = stream.next().await {
            match chunk {
                Ok(bytes) => {
                    for event in parser.push(&bytes) {
                        yield Ok(event);
                    }
                }
                Err(error) => {
                    yield Err(transport_error(provider, error));
                    return;
                }
            }
        }
        for event in parser.finish() {
            yield Ok(event);
        }
    })
}

/// Drive a byte stream into complete lines, for NDJSON and tolerant web APIs.
pub fn lines(
    stream: ByteStream,
    provider: wp_types::ProviderName,
) -> Pin<Box<dyn Stream<Item = Result<String, AdapterError>> + Send>> {
    Box::pin(async_stream::stream! {
        use futures::StreamExt;
        let mut parser = LineParser::new();
        futures::pin_mut!(stream);
        while let Some(chunk) = stream.next().await {
            match chunk {
                Ok(bytes) => {
                    for line in parser.push(&bytes) {
                        yield Ok(line);
                    }
                }
                Err(error) => {
                    yield Err(transport_error(provider, error));
                    return;
                }
            }
        }
        if let Some(line) = parser.finish() {
            yield Ok(line);
        }
    })
}

fn transport_error(
    provider: wp_types::ProviderName,
    error: crate::http::TransportError,
) -> AdapterError {
    match error {
        crate::http::TransportError::Aborted => AdapterError::Aborted,
        crate::http::TransportError::Other(detail) => AdapterError::transport(provider, detail),
    }
}

/// A whole body that is really one JSON document, for providers that ignore
/// `stream: true`.
///
/// The web-API adapter needs this: an endpoint that answers with a single object
/// instead of frames would otherwise deliver **nothing at all**, which looks like a
/// broken model rather than a parser that assumed SSE.
pub fn single_document(text: &str) -> Option<serde_json::Value> {
    serde_json::from_str::<serde_json::Value>(text.trim()).ok()
}

/// Split an SSE `data:` payload from a bare payload line.
pub fn payload_of(line: &str) -> Option<&str> {
    let trimmed = line.trim();
    if trimmed.is_empty() || trimmed.starts_with(':') {
        return None;
    }
    let payload = trimmed.strip_prefix("data:").unwrap_or(trimmed).trim();
    if payload.is_empty() || payload == "[DONE]" {
        return None;
    }
    Some(payload)
}

/// Parse a payload line as JSON.
pub fn payload_json(line: &str) -> Option<serde_json::Value> {
    serde_json::from_str(payload_of(line)?).ok()
}

