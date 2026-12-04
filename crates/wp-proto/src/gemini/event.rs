//! Gemini streaming frames, and the buffered `generateContent` body.
//!
//! Gemini's stream is not a text-delta stream the way the others are: each SSE
//! frame carries a **whole candidate object**, and the client appends the parts it
//! finds. That is why every frame here has the same
//! `candidates[0].content.parts[]` skeleton regardless of what it carries.
//!
//! Two shape decisions:
//!
//! - **Reasoning is a part with `thought: true`.** Its clients separate reasoning
//!   from the answer by that flag; a plain text part would be rendered as the
//!   reply.
//! - **A gateway-executed tool is a `functionResponse` part from the `user` role**,
//!   carrying `waypoint: true`. That is not a `functionCall`, which the client
//!   would treat as its own work to do.
//!
//! There is no terminator event in this protocol: the stream ends when the
//! connection closes, and `finishReason` rides the last candidate.

use bytes::Bytes;
use serde_json::{json, Value};
use wp_types::{ChatResponse, StreamEvent};

use crate::gemini::finish_reason;
use crate::wire::{sse_data, tool_arguments};

/// One candidate carrying `parts`, without a finish reason.
fn candidate(parts: Value, role: &str) -> Value {
    json!({
        "candidates": [{"content": {"role": role, "parts": parts}, "index": 0}],
    })
}

/// Renders a normalized event stream into Gemini SSE frames.
#[derive(Debug, Clone)]
pub struct Renderer {
    model: String,
    closed: bool,
}

impl Renderer {
    /// A renderer for one model.
    pub fn new(model: impl Into<String>) -> Self {
        Self {
            model: model.into(),
            closed: false,
        }
    }

    /// The frames `ev` contributes.
    ///
    /// A tool call is only renderable once a name has arrived: Gemini's
    /// `functionCall` is complete when it appears, so the first fragment of an
    /// OpenAI-style split call produces nothing rather than a nameless call.
    pub fn push(&mut self, ev: &StreamEvent) -> Vec<Bytes> {
        match ev {
            StreamEvent::Reasoning { delta } => vec![sse_data(&candidate(
                json!([{"text": delta, "thought": true}]),
                "model",
            ))],
            StreamEvent::Text { delta } => vec![sse_data(&candidate(json!([{"text": delta}]), "model"))],
            StreamEvent::ToolCall {
                name: Some(name),
                arguments_delta,
                ..
            } => {
                let args = tool_arguments(arguments_delta.as_deref().unwrap_or("{}"));
                vec![sse_data(&candidate(
                    json!([{"functionCall": {"name": name, "args": args}}]),
                    "model",
                ))]
            }
            StreamEvent::ToolCall { name: None, .. } => Vec::new(),
            StreamEvent::ToolResult {
                name,
                ok,
                content,
                ..
            } => vec![sse_data(&candidate(
                json!([{"functionResponse": {
                    "name": name,
                    "response": {"waypoint": true, "ok": ok, "content": content},
                }}]),
                "user",
            ))],
            StreamEvent::Usage { .. } => Vec::new(),
            StreamEvent::Done {
                finish_reason: reason,
                model,
                usage,
                ..
            } => {
                if self.closed {
                    return Vec::new();
                }
                self.closed = true;
                let usage_meta = usage.map(|u| {
                    json!({
                        "promptTokenCount": u.input_tokens,
                        "candidatesTokenCount": u.output_tokens,
                        "totalTokenCount": u.total_tokens,
                    })
                });
                let mut frame = candidate(json!([]), "model");
                frame["candidates"][0]["finishReason"] = json!(finish_reason(*reason));
                if let Some(meta) = usage_meta {
                    frame["usageMetadata"] = meta;
                }
                frame["modelVersion"] = json!(if model.is_empty() {
                    self.model.clone()
                } else {
                    model.clone()
                });
                vec![sse_data(&frame)]
            }
        }
    }

    /// Render a whole stream. No terminator: the last `finishReason` frame is it.
    pub fn stream(&mut self, events: &[StreamEvent]) -> Vec<Bytes> {
        let mut frames = Vec::new();
        for ev in events {
            frames.extend(self.push(ev));
        }
        frames
    }
}

/// The buffered `generateContent` body.
///
/// A function call is a `functionCall` part alongside any text, and a candidate
/// with nothing in it still carries one empty text part: an empty `parts` array
/// makes several clients drop the candidate entirely.
pub fn render_response(r: &ChatResponse) -> Value {
    let mut parts: Vec<Value> = Vec::new();
    if !r.content.is_empty() {
        parts.push(json!({"text": r.content}));
    }
    for call in r.tool_calls.as_deref().unwrap_or_default() {
        parts.push(json!({
            "functionCall": {"name": call.name, "args": tool_arguments(&call.arguments)},
        }));
    }
    if parts.is_empty() {
        parts.push(json!({"text": ""}));
    }

    let mut usage = json!({
        "promptTokenCount": r.usage.input_tokens,
        "candidatesTokenCount": r.usage.output_tokens,
        "totalTokenCount": r.usage.total_tokens,
    });
    if let Some(cached) = r.usage.cache_read_tokens.filter(|n| *n > 0) {
        usage["cachedContentTokenCount"] = json!(cached);
    }

    json!({
        "candidates": [{
            "content": {"role": "model", "parts": parts},
            "finishReason": finish_reason(r.finish_reason),
            "index": 0,
        }],
        "usageMetadata": usage,
        "modelVersion": r.model,
    })
}
