//! Mapping for Anthropic's Messages wire format.
//!
//! Ported from `packages/adapters/src/anthropic-compat.ts`, split from the adapter for the
//! 300-line budget and because the shape differences are worth reading on their own:
//!
//! - tool definitions use `input_schema` (not `parameters`), with no `type` wrapper;
//! - a requested call is a `tool_use` **content block**, not a `tool_calls` array;
//! - a call result is a `tool_result` block inside a **user** message, not a separate
//!   `tool` role;
//! - `tool_choice` is `{type:"auto"|"any"|"tool"|"none"}` — there is no `required`, and
//!   `any` is the closest equivalent;
//! - `stop_reason` is `"tool_use"` and has more values than the shared union
//!   (`refusal`, `pause_turn`, `stop_sequence`).
//!
//! Images are **flattened to text** by [`block_content`]: this adapter builds no `image`
//! blocks, which is why [`crate::capabilities::effective`] says Anthropic has no vision
//! even though the spec claims it.

use serde_json::{json, Value};
use std::collections::HashMap;
use wp_types::{
    content_to_text, FinishReason, Message, MessageContent, MessageRole, StreamEvent, TokenUsage,
    ToolCall, ToolChoice, ToolChoiceKeyword, ToolDefinition,
};

/// Tool definitions, in Anthropic's shape.
pub fn tools_wire(tools: &[ToolDefinition]) -> Vec<Value> {
    tools
        .iter()
        .map(|tool| {
            let mut value = json!({
                "name": tool.name,
                "input_schema": tool
                    .parameters
                    .clone()
                    .unwrap_or_else(|| json!({"type": "object", "properties": {}})),
            });
            if let Some(description) = &tool.description {
                value["description"] = json!(description);
            }
            value
        })
        .collect()
}

/// `tool_choice`, in Anthropic's shape.
pub fn tool_choice_wire(choice: &ToolChoice) -> Value {
    match choice {
        ToolChoice::Keyword(ToolChoiceKeyword::Auto) => json!({"type": "auto"}),
        ToolChoice::Keyword(ToolChoiceKeyword::None) => json!({"type": "none"}),
        // Anthropic has no "required"; "any" is the closest equivalent.
        ToolChoice::Keyword(ToolChoiceKeyword::Required) => json!({"type": "any"}),
        ToolChoice::Named { name } => json!({"type": "tool", "name": name}),
    }
}

/// One normalized turn as an Anthropic message.
pub fn message_to_wire(message: &Message) -> Value {
    match message.role {
        MessageRole::Tool => json!({
            "role": "user",
            "content": [{
                "type": "tool_result",
                "tool_use_id": message.tool_call_id.clone().unwrap_or_default(),
                "content": content_to_text(&message.content),
            }],
        }),
        MessageRole::Assistant => {
            let mut blocks: Vec<Value> = Vec::new();
            let text = content_to_text(&message.content);
            if !text.is_empty() {
                blocks.push(json!({"type": "text", "text": text}));
            }
            for call in message.tool_calls.iter().flatten() {
                blocks.push(json!({
                    "type": "tool_use",
                    "id": call.id,
                    "name": call.name,
                    // Anthropic expects a structured object; the shared representation
                    // keeps a JSON string, so it is parsed here and a failed parse becomes
                    // `{}` rather than a failed request.
                    "input": serde_json::from_str::<Value>(&call.arguments)
                        .unwrap_or_else(|_| json!({})),
                }));
            }
            json!({
                "role": "assistant",
                "content": if blocks.is_empty() { json!("") } else { json!(blocks) },
            })
        }
        _ => json!({
            "role": "user",
            "content": block_content(message),
        }),
    }
}

/// A plain turn's body: text, or flattened text when the body had parts.
fn block_content(message: &Message) -> Value {
    match &message.content {
        MessageContent::Text(text) => json!(text),
        MessageContent::Parts(_) => json!(content_to_text(&message.content)),
    }
}

/// `stop_reason` onto the shared union.
pub fn finish_reason(raw: Option<&str>) -> FinishReason {
    match raw {
        Some("tool_use") => FinishReason::ToolCalls,
        Some("max_tokens") => FinishReason::Length,
        Some("refusal") => FinishReason::ContentFilter,
        // `end_turn`, `stop_sequence`, `pause_turn` and anything unknown: the response was
        // usable but incomplete.
        _ => FinishReason::Stop,
    }
}

/// A `usage` envelope.
///
/// Both cache counters are reported separately: folding them into `input_tokens` silently
/// overcharges, because providers bill them at different rates.
pub fn usage_of(raw: &Value) -> TokenUsage {
    let input = raw.get("input_tokens").and_then(Value::as_u64).unwrap_or(0) as u32;
    let output = raw.get("output_tokens").and_then(Value::as_u64).unwrap_or(0) as u32;
    TokenUsage {
        input_tokens: input,
        output_tokens: output,
        total_tokens: input.saturating_add(output),
        cache_read_tokens: Some(
            raw.get("cache_read_input_tokens")
                .and_then(Value::as_u64)
                .unwrap_or(0) as u32,
        ),
        cache_write_tokens: Some(
            raw.get("cache_creation_input_tokens")
                .and_then(Value::as_u64)
                .unwrap_or(0) as u32,
        ),
    }
}

/// Read `tool_use` blocks into normalized calls, re-serializing `input`.
pub fn tool_calls_of(blocks: &Value) -> Option<Vec<ToolCall>> {
    let calls: Vec<ToolCall> = blocks
        .as_array()?
        .iter()
        .filter(|block| block.get("type").and_then(Value::as_str) == Some("tool_use"))
        .filter_map(|block| {
            Some(ToolCall {
                id: block.get("id")?.as_str()?.to_owned(),
                name: block.get("name")?.as_str()?.to_owned(),
                arguments: block
                    .get("input")
                    .cloned()
                    .unwrap_or_else(|| json!({}))
                    .to_string(),
            })
        })
        .collect();
    (!calls.is_empty()).then_some(calls)
}

/// The visible answer from a content-block array.
///
/// Every `text` block is concatenated. The TS adapter took only the first, which drops the
/// text that follows a `tool_use` block in the same turn.
pub fn content_of(blocks: &Value) -> String {
    blocks
        .as_array()
        .map(|blocks| {
            blocks
                .iter()
                .filter(|block| block.get("type").and_then(Value::as_str) == Some("text"))
                .filter_map(|block| block.get("text").and_then(Value::as_str))
                .collect::<Vec<_>>()
                .join("")
        })
        .unwrap_or_default()
}

/// The stream's cross-frame state, and the mapping for one SSE payload.
///
/// The wire's block index and the tool index the caller sees are **not** the same number: a
/// text block shifts the offsets. Keeping that mapping in a struct here is what lets the
/// adapter's stream loop stay four lines instead of eighty.
#[derive(Default)]
pub struct StreamState {
    /// Next tool index to hand out.
    pub tool_index: u32,
    /// Wire block index -> caller-visible tool index.
    pub tool_indexes: HashMap<u64, u32>,
}

impl StreamState {
    /// A stream at its start.
    pub fn new() -> Self {
        Self::default()
    }

    /// Map one payload onto normalized events, updating the index mapping.
    pub fn absorb(&mut self, payload: &Value) -> Vec<StreamEvent> {
        match payload.get("type").and_then(Value::as_str) {
            Some("content_block_start") => self.started(payload),
            Some("content_block_delta") => self.delta(payload),
            Some("message_delta") => self.completed(payload),
            _ => Vec::new(),
        }
    }

    fn started(&mut self, payload: &Value) -> Vec<StreamEvent> {
        let block = payload.get("content_block").cloned().unwrap_or(Value::Null);
        if block.get("type").and_then(Value::as_str) != Some("tool_use") {
            return Vec::new();
        }
        let wire = payload.get("index").and_then(Value::as_u64).unwrap_or(0);
        self.tool_indexes.insert(wire, self.tool_index);
        let event = StreamEvent::ToolCall {
            index: self.tool_index,
            id: block.get("id").and_then(Value::as_str).map(str::to_owned),
            name: block.get("name").and_then(Value::as_str).map(str::to_owned),
            arguments_delta: None,
        };
        self.tool_index += 1;
        vec![event]
    }

    fn delta(&mut self, payload: &Value) -> Vec<StreamEvent> {
        let delta = payload.get("delta").cloned().unwrap_or(Value::Null);
        match delta.get("type").and_then(Value::as_str) {
            Some("text_delta") => text_event(&delta, "text", false),
            // Never the text channel: a scratchpad is not the reply.
            Some("thinking_delta") => text_event(&delta, "thinking", true),
            Some("input_json_delta") => {
                let wire = payload.get("index").and_then(Value::as_u64).unwrap_or(0);
                vec![StreamEvent::ToolCall {
                    index: self.tool_indexes.get(&wire).copied().unwrap_or(0),
                    id: None,
                    name: None,
                    // A partial JSON fragment; the consumer concatenates by index.
                    arguments_delta: delta
                        .get("partial_json")
                        .and_then(Value::as_str)
                        .map(str::to_owned),
                }]
            }
            _ => Vec::new(),
        }
    }

    fn completed(&self, payload: &Value) -> Vec<StreamEvent> {
        let mut events = Vec::new();
        if let Some(usage) = payload.get("usage").filter(|value| !value.is_null()) {
            events.push(StreamEvent::Usage {
                usage: usage_of(usage),
            });
        }
        if let Some(stop) = payload.pointer("/delta/stop_reason").and_then(Value::as_str) {
            events.push(StreamEvent::Done {
                finish_reason: finish_reason(Some(stop)),
                model: String::new(),
                id: String::new(),
                usage: None,
            });
        }
        events
    }
}

/// A text-bearing delta, as reasoning or as text.
fn text_event(delta: &Value, field: &str, reasoning: bool) -> Vec<StreamEvent> {
    let Some(text) = delta.get(field).and_then(Value::as_str) else {
        return Vec::new();
    };
    if text.is_empty() {
        return Vec::new();
    }
    if reasoning {
        vec![StreamEvent::Reasoning {
            delta: text.to_owned(),
        }]
    } else {
        vec![StreamEvent::Text {
            delta: text.to_owned(),
        }]
    }
}
