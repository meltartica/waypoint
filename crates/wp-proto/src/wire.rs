//! Byte-level primitives shared by all five surfaces.
//!
//! This owns **how** bytes are framed, not **what** goes in a frame: SSE field
//! layout, the NDJSON line terminator, the streaming header set, and the tolerant
//! tool-argument parse every surface needs.
//!
//! It exists inside this crate because `wp-stream` (the planned owner of SSE and
//! NDJSON framing) is still a skeleton. When it lands, these three framers are
//! what this crate should delegate to; nothing else here touches an envelope.
//!
//! Invariants:
//!
//! - **`Connection` is never set.** It is hop-by-hop, and emitting `keep-alive`
//!   made nginx report "upstream prematurely closed connection" on long streams
//!   while the API logged 200. `X-Accel-Buffering: no` plus `Cache-Control:
//!   no-cache` is the proxy-safe pair.
//! - **A failed tool-argument parse returns `{}`, never an error.** Models emit
//!   invalid JSON often enough that throwing would fail a whole turn over a
//!   cosmetic field.

use bytes::Bytes;
use serde_json::Value;
use wp_types::{Message, MessageContent, MessageRole};

use crate::Protocol;

/// Serialise a JSON value.
///
/// Infallible for [`Value`]: it holds no non-string map keys and no non-finite
/// numbers, so the only failure mode `serde_json::to_string` has is unreachable
/// here. Falling back to `null` rather than panicking keeps a renderer total.
pub fn json_text(v: &Value) -> String {
    serde_json::to_string(v).unwrap_or_else(|_| "null".to_owned())
}

/// One unnamed SSE frame: `data: {json}\n\n`.
pub fn sse_data(v: &Value) -> Bytes {
    Bytes::from(format!("data: {}\n\n", json_text(v)))
}

/// One named SSE frame: `event: {name}\ndata: {json}\n\n`.
///
/// Anthropic and the Responses API both require the `event:` line: their clients
/// dispatch on it and ignore `data`-only frames.
pub fn sse_event(name: &str, v: &Value) -> Bytes {
    Bytes::from(format!("event: {name}\ndata: {}\n\n", json_text(v)))
}

/// OpenAI's `data: [DONE]\n\n` sentinel. Exactly one per stream.
pub fn sse_done() -> Bytes {
    Bytes::from("data: [DONE]\n\n")
}

/// One NDJSON line: `{json}\n`.
///
/// Ollama's format has no `data:` prefix and no blank line; a client reads until
/// it has a whole object per line. Emitting SSE here is the classic port bug.
pub fn ndjson_line(v: &Value) -> Bytes {
    Bytes::from(format!("{}\n", json_text(v)))
}

/// Headers for a streaming response of `p`.
///
/// Deliberately contains **no** `Connection` entry: it is hop-by-hop and setting
/// it at the origin is what broke long streams behind nginx. `X-Accel-Buffering`
/// is included for the NDJSON surface too, where the TS source omits it: proxy
/// buffering is not SSE-specific, and the header is inert without a proxy.
pub fn streaming_headers(p: Protocol) -> Vec<(&'static str, &'static str)> {
    vec![
        ("Content-Type", p.content_type()),
        ("Cache-Control", "no-cache"),
        ("X-Accel-Buffering", "no"),
    ]
}

/// Parse a model's tool-argument JSON string, tolerating garbage.
///
/// Several surfaces render tool arguments as a structured object rather than the
/// string the model produced (Anthropic `input`, Gemini `args`, Ollama
/// `tool_calls`). A model that emitted a truncated fragment must not fail the
/// turn, so a failed parse becomes `{}` — the same fallback the TS used in four
/// separate copies of `safeParse`.
pub fn tool_arguments(raw: &str) -> Value {
    serde_json::from_str(raw).unwrap_or_else(|_| Value::Object(serde_json::Map::new()))
}

/// Build a [`Message`] with no optional fields set.
///
/// Every request parser fills the same five fields; naming it once keeps the
/// parsers to their actual concern (deciding role and body).
pub fn message(role: MessageRole, content: MessageContent) -> Message {
    Message {
        role,
        content,
        name: None,
        tool_call_id: None,
        tool_calls: None,
    }
}

/// A non-negative JSON integer as `u32`, or `None`.
///
/// `as_u64` alone would accept a float that `as_u64` happens to round; callers
/// that need an integer (token caps) must not accept `12.7`.
pub fn json_u32(v: &Value) -> Option<u32> {
    let n = v.as_i64()?;
    u32::try_from(n).ok()
}

/// A JSON number as `f32`, or `None`.
pub fn json_f32(v: &Value) -> Option<f32> {
    v.as_f64().map(|n| n as f32)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn sse_and_ndjson_framing_differ_at_the_separator() {
        let body = json!({"a": 1});
        assert_eq!(sse_data(&body), Bytes::from_static(b"data: {\"a\":1}\n\n"));
        assert_eq!(ndjson_line(&body), Bytes::from_static(b"{\"a\":1}\n"));
        assert_eq!(
            sse_event("ping", &body),
            Bytes::from_static(b"event: ping\ndata: {\"a\":1}\n\n")
        );
    }

    #[test]
    fn invalid_tool_arguments_become_an_empty_object() {
        assert_eq!(tool_arguments("{\"q\":"), json!({}));
        assert_eq!(tool_arguments("{\"q\":1}"), json!({"q": 1}));
    }
}
