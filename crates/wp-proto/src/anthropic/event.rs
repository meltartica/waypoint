//! Anthropic streaming events, and the buffered `Message` body.
//!
//! [`Renderer`] is a small state machine, because Anthropic's stream is one: a
//! `content_block_start` must precede its deltas, a `content_block_stop` must close
//! it, and `thinking` and `text` can never share a block.
//!
//! Three invariants are owned here:
//!
//! - **`message_stop` is emitted exactly once.** The service may yield more than
//!   one terminal event; the second is swallowed (`closed`), because a second
//!   `message_stop` closes the client's stream twice and the second close is silent.
//! - **Thinking is a real content block, not text.** It is closed before any text or
//!   tool-use block starts; folding it into `text` leaks the scratchpad as the answer.
//! - **A gateway-executed tool never opens a `tool_use` block.** The client would
//!   run the tool a second time; it gets a gateway-marked text delta instead.

use std::collections::BTreeMap;

use bytes::Bytes;
use serde_json::{json, Value};
use wp_types::{ChatResponse, FinishReason, StreamEvent, TokenUsage};

use crate::anthropic::stop_reason;
use crate::wire::{sse_event, tool_arguments};

/// `content_block_start` for `block` at `index`.
fn block_start(index: u32, block: Value) -> Bytes {
    sse_event(
        "content_block_start",
        &json!({"type": "content_block_start", "index": index, "content_block": block}),
    )
}

/// `content_block_stop` for `index`.
fn block_stop(index: u32) -> Bytes {
    sse_event(
        "content_block_stop",
        &json!({"type": "content_block_stop", "index": index}),
    )
}

/// `content_block_delta` for `index`.
fn block_delta(index: u32, delta: Value) -> Bytes {
    sse_event(
        "content_block_delta",
        &json!({"type": "content_block_delta", "index": index, "delta": delta}),
    )
}

/// Renders a normalized event stream into Anthropic SSE frames.
#[derive(Debug, Clone)]
pub struct Renderer {
    id: String,
    model: String,
    block_index: u32,
    text_open: bool,
    thinking_open: bool,
    closed: bool,
    pending_usage: Option<TokenUsage>,
    /// Stream tool index → content block index.
    tool_blocks: BTreeMap<u32, u32>,
}

impl Renderer {
    /// A renderer for one response.
    pub fn new(id: impl Into<String>, model: impl Into<String>) -> Self {
        Self {
            id: id.into(),
            model: model.into(),
            block_index: 0,
            text_open: false,
            thinking_open: false,
            closed: false,
            pending_usage: None,
            tool_blocks: BTreeMap::new(),
        }
    }

    /// The `message_start` frame. Always first, and exactly once.
    pub fn start(&self) -> Bytes {
        sse_event(
            "message_start",
            &json!({
                "type": "message_start",
                "message": {
                    "id": self.id,
                    "type": "message",
                    "role": "assistant",
                    "model": self.model,
                    "content": [],
                    "stop_reason": null,
                    "stop_sequence": null,
                    "stop_details": null,
                    "container": null,
                    "usage": {"input_tokens": 0, "output_tokens": 0},
                },
            }),
        )
    }

    /// Close whatever block is open and advance the block counter.
    fn close_open_blocks(&mut self) -> Vec<Bytes> {
        let mut frames = Vec::new();
        if self.thinking_open {
            frames.push(block_stop(self.block_index));
            self.thinking_open = false;
            self.block_index += 1;
        }
        if self.text_open {
            frames.push(block_stop(self.block_index));
            self.text_open = false;
            self.block_index += 1;
        }
        frames
    }

    /// One reasoning delta: open a thinking block if needed, then a delta in it.
    fn push_reasoning(&mut self, delta: &str) -> Vec<Bytes> {
        let mut frames = Vec::new();
        if !self.thinking_open {
            frames.extend(self.close_open_blocks());
            self.thinking_open = true;
            frames.push(block_start(
                self.block_index,
                json!({"type": "thinking", "thinking": "", "signature": ""}),
            ));
        }
        frames.push(block_delta(
            self.block_index,
            json!({"type": "thinking_delta", "thinking": delta}),
        ));
        frames
    }

    /// One text delta. Thinking closes first: the two cannot share a block.
    fn push_text(&mut self, delta: &str) -> Vec<Bytes> {
        let mut frames = Vec::new();
        if self.thinking_open {
            frames.push(block_stop(self.block_index));
            self.thinking_open = false;
            self.block_index += 1;
        }
        if !self.text_open {
            self.text_open = true;
            frames.push(block_start(
                self.block_index,
                json!({"type": "text", "text": "", "citations": null}),
            ));
        }
        frames.push(block_delta(
            self.block_index,
            json!({"type": "text_delta", "text": delta}),
        ));
        frames
    }

    /// A tool-call fragment: one `tool_use` block per stream index, then
    /// `input_json_delta` fragments into it.
    fn push_tool(&mut self, index: u32, id: Option<&str>, name: Option<&str>, args: Option<&str>) -> Vec<Bytes> {
        let mut frames = Vec::new();
        if !self.tool_blocks.contains_key(&index) {
            frames.extend(self.close_open_blocks());
            let block = self.block_index;
            self.tool_blocks.insert(index, block);
            frames.push(block_start(
                block,
                json!({
                    "type": "tool_use",
                    "id": id.map(str::to_owned).unwrap_or_else(|| format!("toolu_{index}")),
                    "name": name.unwrap_or_default(),
                    "input": {},
                    "caller": {"type": "direct"},
                }),
            ));
            self.block_index += 1;
        }
        if let Some(args) = args {
            let block = self.tool_blocks[&index];
            frames.push(block_delta(
                block,
                json!({"type": "input_json_delta", "partial_json": args}),
            ));
        }
        frames
    }

    /// The terminal sequence: close open blocks, `message_delta`, `message_stop`.
    fn finish(&mut self, reason: FinishReason, usage: Option<&TokenUsage>) -> Vec<Bytes> {
        if self.closed {
            return Vec::new();
        }
        self.closed = true;
        let mut frames = self.close_open_blocks();
        let tool_blocks: Vec<u32> = self.tool_blocks.values().copied().collect();
        for block in tool_blocks {
            frames.push(block_stop(block));
        }
        let output_tokens = usage
            .map(|u| u.output_tokens)
            .or(self.pending_usage.map(|u| u.output_tokens))
            .unwrap_or(0);
        // Faithful to the source: the streaming path reports only `tool_use` or
        // `end_turn`, while the buffered body maps `length` -> `max_tokens` and
        // `content_filter` -> `refusal`. A streamed turn that hit its cap says
        // `end_turn`, which is what Claude Code already sees today.
        let stop = if reason == FinishReason::ToolCalls {
            "tool_use"
        } else {
            "end_turn"
        };
        frames.push(sse_event(
            "message_delta",
            &json!({
                "type": "message_delta",
                "delta": {"stop_reason": stop, "stop_sequence": null},
                "usage": {"output_tokens": output_tokens},
            }),
        ));
        frames.push(sse_event("message_stop", &json!({"type": "message_stop"})));
        frames
    }

    /// The frames `ev` contributes.
    pub fn push(&mut self, ev: &StreamEvent) -> Vec<Bytes> {
        match ev {
            StreamEvent::Reasoning { delta } => self.push_reasoning(delta),
            StreamEvent::Text { delta } => self.push_text(delta),
            StreamEvent::ToolCall {
                index,
                id,
                name,
                arguments_delta,
            } => self.push_tool(*index, id.as_deref(), name.as_deref(), arguments_delta.as_deref()),
            StreamEvent::ToolResult { name, ok, .. } => {
                let outcome = if *ok { "succeeded" } else { "failed" };
                vec![block_delta(
                    self.block_index,
                    json!({
                        "type": "text_delta",
                        "text": format!("\n[waypoint: {name} {outcome}]\n"),
                    }),
                )]
            }
            StreamEvent::Usage { usage } => {
                // Carried into `message_delta`: emitting it here too would double
                // the terminator's accounting.
                self.pending_usage = Some(*usage);
                Vec::new()
            }
            StreamEvent::Done {
                finish_reason,
                usage,
                ..
            } => self.finish(*finish_reason, usage.as_ref()),
        }
    }

    /// Render a whole stream: `message_start`, every event, then the terminator.
    pub fn stream(&mut self, events: &[StreamEvent]) -> Vec<Bytes> {
        let mut frames = vec![self.start()];
        for ev in events {
            frames.extend(self.push(ev));
        }
        frames
    }
}

/// The buffered `Message` body, with all ten declared fields present.
///
/// `input` is the **parsed** arguments object here: Anthropic's schema says
/// `input: object`, unlike the normalized string, so a model that emitted
/// truncated JSON gets `{}` rather than a string the client cannot read.
pub fn render_message(r: &ChatResponse) -> Value {
    let calls = r.tool_calls.as_deref().unwrap_or_default();
    let mut content: Vec<Value> = Vec::new();
    if !r.content.is_empty() {
        content.push(json!({"type": "text", "text": r.content, "citations": null}));
    }
    for call in calls {
        content.push(json!({
            "type": "tool_use",
            "id": call.id,
            "name": call.name,
            "input": tool_arguments(&call.arguments),
            "caller": {"type": "direct"},
        }));
    }
    if content.is_empty() {
        content.push(json!({"type": "text", "text": "", "citations": null}));
    }

    json!({
        "id": r.id,
        "type": "message",
        "role": "assistant",
        "model": r.model,
        "content": content,
        "stop_reason": if calls.is_empty() { stop_reason(r.finish_reason) } else { "tool_use" },
        "stop_sequence": null,
        "stop_details": null,
        "container": null,
        "usage": {
            "input_tokens": r.usage.input_tokens,
            "output_tokens": r.usage.output_tokens,
            "cache_creation": null,
            "cache_creation_input_tokens": r.usage.cache_write_tokens,
            "cache_read_input_tokens": r.usage.cache_read_tokens,
            "inference_geo": null,
            "output_tokens_details": null,
            "server_tool_use": null,
            "service_tier": null,
        },
    })
}
