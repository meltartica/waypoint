//! OpenAI Chat Completions streaming: one `StreamEvent` in, chunk frames out.
//!
//! Every frame echoes `id`, `object`, `created` and `model`, which is why a chunk
//! renderer needs [`ChunkMeta`] and not just the response id — a client that
//! renders the model name or a timestamp has nowhere else to read it from.
//!
//! Invariants owned here:
//!
//! - **A gateway-executed tool produces no `delta.tool_calls`.** The adapter
//!   already streamed the call, so a second `tool_calls` row from the gateway's
//!   own execution makes the client run the tool again and the row spins forever.
//!   [`StreamEvent::ToolResult`] renders as the `waypoint_tool_result` extension
//!   on an otherwise empty delta, and `finish_reason` stays null.
//! - **`data: [DONE]` is written by the caller, once.** [`terminator`] is separate
//!   from [`render`] on purpose: emitting it per event closes the client's parser
//!   early, and emitting it twice makes the second close silent.

use bytes::Bytes;
use serde_json::{json, Value};
use wp_types::{StreamEvent, TokenUsage};

use crate::wire::{sse_data, sse_done};
use crate::openai::finish_reason;

/// The fields every OpenAI chunk repeats.
#[derive(Debug, Clone, Copy)]
pub struct ChunkMeta<'a> {
    /// The gateway response id, e.g. `chatcmpl-1700000000000`.
    pub id: &'a str,
    /// The model that actually ran (not the alias).
    pub model: &'a str,
    /// Unix **seconds**. OpenAI clients show this as the creation time.
    pub created: i64,
}

impl<'a> ChunkMeta<'a> {
    /// Build chunk metadata from its three wire fields.
    pub fn new(id: &'a str, model: &'a str, created: i64) -> Self {
        Self { id, model, created }
    }
}

/// One chunk envelope around `delta`.
fn chunk(meta: &ChunkMeta<'_>, delta: Value, finish: Option<&str>) -> Value {
    json!({
        "id": meta.id,
        "object": "chat.completion.chunk",
        "created": meta.created,
        "model": meta.model,
        "choices": [{
            "index": 0,
            "delta": delta,
            "finish_reason": finish,
        }],
    })
}

/// The `usage`-only chunk OpenAI sends at most once, after the finish chunk.
///
/// Its `choices` array is empty: a client that sums deltas must not read it as
/// another piece of the answer.
fn usage_chunk(meta: &ChunkMeta<'_>, usage: &TokenUsage) -> Bytes {
    sse_data(&json!({
        "id": meta.id,
        "object": "chat.completion.chunk",
        "created": meta.created,
        "model": meta.model,
        "choices": [],
        "usage": {
            "prompt_tokens": usage.input_tokens,
            "completion_tokens": usage.output_tokens,
            "total_tokens": usage.total_tokens,
        },
    }))
}

/// The opening frame: `{"role":"assistant","content":""}`.
///
/// Sent before any event. Clients key their assistant bubble off it, and an
/// assistant bubble with no text is what makes a streaming client show a reply at
/// all.
pub fn opening(meta: &ChunkMeta<'_>) -> Bytes {
    sse_data(&chunk(
        meta,
        json!({"role": "assistant", "content": ""}),
        None,
    ))
}

/// The frames `ev` contributes.
///
/// Zero frames means the event has no OpenAI representation:
/// [`StreamEvent::Usage`] is the only one, because usage rides the terminal chunk
/// here. Two frames happen only for a terminal event that carries usage.
pub fn render(ev: &StreamEvent, meta: &ChunkMeta<'_>) -> Vec<Bytes> {
    match ev {
        StreamEvent::Text { delta } => vec![sse_data(&chunk(meta, json!({"content": delta}), None))],
        StreamEvent::Reasoning { delta } => vec![sse_data(&chunk(
            meta,
            json!({"reasoning_content": delta}),
            None,
        ))],
        StreamEvent::ToolCall {
            index,
            id,
            name,
            arguments_delta,
        } => {
            let mut function = serde_json::Map::new();
            if let Some(name) = name {
                function.insert("name".into(), Value::from(name.clone()));
            }
            if let Some(args) = arguments_delta {
                function.insert("arguments".into(), Value::from(args.clone()));
            }
            let mut call = serde_json::Map::new();
            call.insert("index".into(), Value::from(*index));
            if let Some(id) = id {
                call.insert("id".into(), Value::from(id.clone()));
            }
            call.insert("type".into(), Value::from("function"));
            call.insert("function".into(), Value::Object(function));
            let delta = json!({"tool_calls": [Value::Object(call)]});
            vec![sse_data(&chunk(meta, delta, None))]
        }
        // TRAP: never a `tool_calls` delta here. The gateway ran it; the wire says
        // so with an extension field and an empty delta.
        StreamEvent::ToolResult {
            id,
            name,
            ok,
            content,
        } => {
            let mut frame = chunk(meta, json!({}), None);
            frame["waypoint_tool_result"] = json!({
                "tool_call_id": id,
                "name": name,
                "ok": ok,
                "content": content,
            });
            vec![sse_data(&frame)]
        }
        StreamEvent::Usage { .. } => Vec::new(),
        StreamEvent::Done {
            finish_reason: reason,
            usage,
            ..
        } => {
            let mut frames = vec![sse_data(&chunk(
                meta,
                json!({}),
                Some(finish_reason(*reason)),
            ))];
            if let Some(usage) = usage {
                frames.push(usage_chunk(meta, usage));
            }
            frames
        }
    }
}

/// `data: [DONE]\n\n`.
pub fn terminator() -> Bytes {
    sse_done()
}

/// Render a whole stream: opening frame, one frame per event, then `[DONE]`.
///
/// The convenience the axum shim (and every test) wants when it does not need to
/// interleave other work. The incremental path is [`opening`] + [`render`] +
/// [`terminator`]; both end with exactly one `[DONE]`.
pub fn stream(events: &[StreamEvent], meta: &ChunkMeta<'_>) -> Vec<Bytes> {
    let mut frames = vec![opening(meta)];
    for ev in events {
        frames.extend(render(ev, meta));
    }
    frames.push(terminator());
    frames
}
