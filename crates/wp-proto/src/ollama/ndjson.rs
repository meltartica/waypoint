//! Ollama's NDJSON line shapes: streaming frames and buffered bodies.
//!
//! **Never SSE.** One JSON object per line, newline-terminated, no `data:` prefix
//! and no blank line between records. A client that receives SSE framing reads zero
//! records and the request looks like it hung.
//!
//! Shape decisions worth keeping:
//!
//! - **Reasoning rides `message.thinking`**, the same field `ollama run` prints,
//!   with `content` explicitly empty. Dropping it made a thinking model look stalled
//!   on nothing: the wait was real work the client could not see.
//! - **A gateway-executed tool is a `role: "tool"` message plus a
//!   `waypoint_tool_result` marker**, because this protocol has no "already
//!   executed" frame. It is never a `tool_calls` entry, which a client would run.
//! - **`done: true` is the terminator**, exactly once, and it carries the token
//!   counts (`prompt_eval_count` / `eval_count`) rather than a separate usage line.
//!
//! Known gap, ported as-is: the streaming path emits nothing for a client tool call
//! (`StreamEvent::ToolCall`). The buffered body does report `tool_calls`. A streaming
//! Ollama client using tools therefore never sees the call; the TS route has no
//! branch for it and adding one would invent a frame shape Ollama does not define.

use bytes::Bytes;
use serde_json::{json, Value};
use wp_types::{ChatResponse, StreamEvent};

use crate::wire::{ndjson_line, tool_arguments};

/// The two fields every Ollama line repeats.
#[derive(Debug, Clone, Copy)]
pub struct OllamaMeta<'a> {
    /// The model id the caller asked for (Ollama echoes the request, not the route).
    pub model: &'a str,
    /// An ISO-8601 timestamp, supplied by the caller: this crate holds no clock.
    pub created_at: &'a str,
}

impl<'a> OllamaMeta<'a> {
    /// Build line metadata from its two wire fields.
    pub fn new(model: &'a str, created_at: &'a str) -> Self {
        Self { model, created_at }
    }
}

/// One non-terminal line carrying `message`.
fn line(meta: &OllamaMeta<'_>, message: Value) -> Bytes {
    ndjson_line(&json!({
        "model": meta.model,
        "created_at": meta.created_at,
        "message": message,
        "done": false,
    }))
}

/// `done_reason`: this protocol reports only `length` or `stop`.
fn done_reason(r: &ChatResponse) -> &'static str {
    if r.finish_reason == wp_types::FinishReason::Length {
        "length"
    } else {
        "stop"
    }
}

/// The frames `ev` contributes.
///
/// A terminal event that arrives twice yields one `done: true` line: the stream
/// helper truncates after the first, and a shim that pushes incrementally stops its
/// loop there.
pub fn render(ev: &StreamEvent, meta: &OllamaMeta<'_>) -> Vec<Bytes> {
    match ev {
        StreamEvent::Text { delta } => vec![line(
            meta,
            json!({"role": "assistant", "content": delta}),
        )],
        StreamEvent::Reasoning { delta } => vec![line(
            meta,
            json!({"role": "assistant", "content": "", "thinking": delta}),
        )],
        StreamEvent::ToolResult {
            id,
            name,
            ok,
            content,
        } => {
            let frame = json!({
                "model": meta.model,
                "created_at": meta.created_at,
                "message": {"role": "tool", "content": content, "tool_name": name},
                "waypoint_tool_result": {"ok": ok, "tool_call_id": id},
                "done": false,
            });
            vec![ndjson_line(&frame)]
        }
        // No frame shape exists for a client tool call in this protocol; see the
        // module doc.
        StreamEvent::ToolCall { .. } => Vec::new(),
        StreamEvent::Usage { .. } => Vec::new(),
        StreamEvent::Done {
            finish_reason,
            usage,
            ..
        } => {
            let reason = if *finish_reason == wp_types::FinishReason::Length {
                "length"
            } else {
                "stop"
            };
            vec![ndjson_line(&json!({
                "model": meta.model,
                "created_at": meta.created_at,
                "message": {"role": "assistant", "content": ""},
                "done": true,
                "done_reason": reason,
                "prompt_eval_count": usage.map(|u| u.input_tokens).unwrap_or(0),
                "eval_count": usage.map(|u| u.output_tokens).unwrap_or(0),
            }))]
        }
    }
}

/// Render a whole stream, stopping after the first terminal event.
///
/// Truncating is what makes `done: true` appear exactly once even if the service
/// yields a second terminal event.
pub fn stream(events: &[StreamEvent], meta: &OllamaMeta<'_>) -> Vec<Bytes> {
    let mut frames = Vec::new();
    for ev in events {
        frames.extend(render(ev, meta));
        if matches!(ev, StreamEvent::Done { .. }) {
            break;
        }
    }
    frames
}

/// The buffered `/api/chat` body.
///
/// `tool_calls` here carries only `function` (no `id`): that is Ollama's shape, and
/// the arguments are a **structured object**, so a model that emitted invalid JSON
/// becomes `{}` rather than a string the client cannot read.
pub fn render_chat(r: &ChatResponse, meta: &OllamaMeta<'_>) -> Value {
    let calls = r.tool_calls.as_deref().unwrap_or_default();
    let mut message = json!({"role": "assistant", "content": r.content});
    if !calls.is_empty() {
        message["tool_calls"] = calls
            .iter()
            .map(|call| {
                json!({"function": {
                    "name": call.name,
                    "arguments": tool_arguments(&call.arguments),
                }})
            })
            .collect();
    }
    json!({
        "model": meta.model,
        "created_at": meta.created_at,
        "message": message,
        "done": true,
        "done_reason": done_reason(r),
        "total_duration": r.latency_ms.saturating_mul(1_000_000),
        "prompt_eval_count": r.usage.input_tokens,
        "eval_count": r.usage.output_tokens,
    })
}

/// The buffered `/api/generate` body.
///
/// `context` is always empty: it is Ollama's opaque token array, and this gateway
/// has no KV cache to hand back.
pub fn render_generate(r: &ChatResponse, meta: &OllamaMeta<'_>) -> Value {
    json!({
        "model": meta.model,
        "created_at": meta.created_at,
        "response": r.content,
        "done": true,
        "done_reason": done_reason(r),
        "context": [],
        "total_duration": r.latency_ms.saturating_mul(1_000_000),
        "prompt_eval_count": r.usage.input_tokens,
        "eval_count": r.usage.output_tokens,
    })
}

/// `/api/generate` with `stream: true`, which is answered from a finished
/// generation: one empty line with `done: false`, then the whole answer.
pub fn render_generate_stream(r: &ChatResponse, meta: &OllamaMeta<'_>) -> Vec<Bytes> {
    let mut opening = render_generate(r, meta);
    opening["response"] = Value::from("");
    opening["done"] = Value::Bool(false);
    vec![
        ndjson_line(&opening),
        ndjson_line(&render_generate(r, meta)),
    ]
}
