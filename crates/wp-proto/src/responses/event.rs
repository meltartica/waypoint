//! Responses streaming events, and the buffered `response` body.
//!
//! The live stream is three event families: `response.created`, deltas, and
//! `response.completed`. Two shape decisions matter to a client:
//!
//! - **Reasoning is `response.reasoning_summary_text.delta`, never
//!   `output_text.delta`.** A summary is not the answer, and a client that folds
//!   them prints the scratchpad as the reply.
//! - **`response.completed` carries the assembled `output` array**, so a client
//!   that only reads the terminal frame still sees the final text.
//!
//! Known gap, ported as-is: the streaming path emits **no** `function_call` item
//! for a streamed client tool call (only the buffered body does). A client watching
//! a stream therefore sees the call only via `finish`, not as an item; the TS route
//! has no branch for it and inventing one would change what Codex does today.

use bytes::Bytes;
use serde_json::{json, Value};
use wp_types::{ChatResponse, StreamEvent, TokenUsage};

use crate::wire::sse_event;

/// Renders a normalized event stream into Responses SSE frames.
#[derive(Debug, Clone)]
pub struct Renderer {
    id: String,
    model: String,
    created: i64,
    text: String,
    usage: Option<TokenUsage>,
    closed: bool,
}

impl Renderer {
    /// A renderer for one response. `created` is Unix **seconds**.
    pub fn new(id: impl Into<String>, model: impl Into<String>, created: i64) -> Self {
        Self {
            id: id.into(),
            model: model.into(),
            created,
            text: String::new(),
            usage: None,
            closed: false,
        }
    }

    /// The `response.created` frame: status `in_progress` with no output yet.
    pub fn start(&self) -> Bytes {
        sse_event(
            "response.created",
            &json!({
                "type": "response.created",
                "response": {
                    "id": self.id,
                    "object": "response",
                    "created_at": self.created,
                    "status": "in_progress",
                    "model": self.model,
                    "output": [],
                },
            }),
        )
    }

    /// The terminal `response.completed` frame, with the assembled output.
    fn complete(&mut self, model: Option<&str>) -> Bytes {
        let output = if self.text.is_empty() {
            Vec::new()
        } else {
            vec![json!({
                "type": "message",
                "id": format!("msg_{}", self.id),
                "status": "completed",
                "role": "assistant",
                "content": [{"type": "output_text", "text": self.text, "annotations": []}],
            })]
        };
        let usage = self.usage.map(|u| {
            json!({
                "input_tokens": u.input_tokens,
                "output_tokens": u.output_tokens,
                "total_tokens": u.total_tokens,
            })
        });
        sse_event(
            "response.completed",
            &json!({
                "type": "response.completed",
                "response": {
                    "id": self.id,
                    "object": "response",
                    "created_at": self.created,
                    "status": "completed",
                    "model": model.unwrap_or(&self.model),
                    "output": output,
                    "output_text": self.text,
                    "usage": usage,
                },
            }),
        )
    }

    /// The frames `ev` contributes.
    pub fn push(&mut self, ev: &StreamEvent) -> Vec<Bytes> {
        match ev {
            StreamEvent::Reasoning { delta } => vec![sse_event(
                "response.reasoning_summary_text.delta",
                &json!({
                    "type": "response.reasoning_summary_text.delta",
                    // Stable for the whole response, so a client groups the deltas
                    // into one reasoning item instead of one per token.
                    "item_id": format!("rs_{}", self.id),
                    "output_index": 0,
                    "summary_index": 0,
                    "delta": delta,
                }),
            )],
            StreamEvent::Text { delta } => {
                self.text.push_str(delta);
                vec![sse_event(
                    "response.output_text.delta",
                    &json!({
                        "type": "response.output_text.delta",
                        "item_id": format!("msg_{}", self.id),
                        "output_index": 0,
                        "content_index": 0,
                        "delta": delta,
                    }),
                )]
            }
            StreamEvent::ToolResult {
                id,
                name,
                ok,
                content,
            } => vec![sse_event(
                "response.waypoint_tool_result",
                &json!({
                    "type": "response.waypoint_tool_result",
                    "tool_call_id": id,
                    "name": name,
                    "ok": ok,
                    "content": content,
                }),
            )],
            // A client tool call has no streaming item here; see the module doc.
            StreamEvent::ToolCall { .. } => Vec::new(),
            StreamEvent::Usage { usage } => {
                self.usage = Some(*usage);
                Vec::new()
            }
            StreamEvent::Done { model, .. } => {
                // Defensive, matching the Anthropic renderer: a second terminal
                // event closes the client's stream twice.
                if self.closed {
                    return Vec::new();
                }
                self.closed = true;
                let name = if model.is_empty() {
                    None
                } else {
                    Some(model.as_str())
                };
                vec![self.complete(name)]
            }
        }
    }

    /// Render a whole stream: `response.created`, every event, `response.completed`.
    pub fn stream(&mut self, events: &[StreamEvent]) -> Vec<Bytes> {
        let mut frames = vec![self.start()];
        for ev in events {
            frames.extend(self.push(ev));
        }
        frames
    }
}

/// The buffered `response` body, built to the full SDK `Response` shape.
///
/// `echo` is the caller's request body: `instructions`, `metadata`, `temperature`,
/// `top_p`, `tool_choice`, `tools` and `previous_response_id` are echoed back
/// because a client compares them against what it sent. Nullable fields are
/// explicit `null` rather than omitted.
pub fn render_response(r: &ChatResponse, created: i64, echo: &Value) -> Value {
    let mut output: Vec<Value> = r
        .tool_calls
        .as_deref()
        .unwrap_or_default()
        .iter()
        .map(|call| {
            json!({
                "type": "function_call",
                "call_id": call.id,
                "name": call.name,
                "arguments": call.arguments,
                "id": format!("fc_{}", call.id),
                "status": "completed",
            })
        })
        .collect();
    if !r.content.is_empty() {
        output.push(json!({
            "type": "message",
            "id": format!("msg_{}", r.id),
            "status": "completed",
            "role": "assistant",
            "content": [{"type": "output_text", "text": r.content, "annotations": []}],
        }));
    }

    json!({
        "id": format!("resp_{}", r.id),
        "object": "response",
        "created_at": created,
        "completed_at": created,
        "status": "completed",
        "model": r.model,
        "output": output,
        "output_text": r.content,
        "error": null,
        "incomplete_details": null,
        "instructions": echo.get("instructions").cloned().unwrap_or(Value::Null),
        "metadata": echo.get("metadata").cloned().unwrap_or(Value::Null),
        "parallel_tool_calls": true,
        "temperature": echo.get("temperature").cloned().unwrap_or(Value::Null),
        "top_p": echo.get("top_p").cloned().unwrap_or(Value::Null),
        "tool_choice": echo.get("tool_choice").cloned().unwrap_or_else(|| json!("auto")),
        "tools": echo.get("tools").cloned().unwrap_or_else(|| json!([])),
        "max_output_tokens": echo.get("max_output_tokens").cloned().unwrap_or(Value::Null),
        "previous_response_id": echo.get("previous_response_id").cloned().unwrap_or(Value::Null),
        "reasoning": null,
        "service_tier": "default",
        "usage": {
            "input_tokens": r.usage.input_tokens,
            "input_tokens_details": {"cached_tokens": r.usage.cache_read_tokens.unwrap_or(0)},
            "output_tokens": r.usage.output_tokens,
            "output_tokens_details": {"reasoning_tokens": 0},
            "total_tokens": r.usage.total_tokens,
        },
    })
}
