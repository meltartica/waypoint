//! The Responses wire format: request shaping and event mapping for Codex.
//!
//! Split out of `providers/codex.rs` for the 300-line budget (`docs/rust-porting-guide.md`
//! §2), and because the mapping is the part worth reading on its own — every rule below is a
//! silent failure, not a 400:
//!
//! - a `tool` turn becomes `function_call_output` keyed by its call id (`role: "tool"` is
//!   rejected outright, so a multi-turn tool loop would fail on its second round);
//! - an assistant turn that requested tools replays them as `function_call` items **before**
//!   its text, because the backend pairs each output to a preceding call;
//! - tool definitions are FLAT, and the nested shape is accepted as a tool with no name;
//! - reasoning arrives under two names and is never folded into `output_text`.

use serde_json::{json, Value};
use std::collections::BTreeMap;
use wp_types::{content_to_text, ChatRequest, FinishReason, MessageRole, StreamEvent, TokenUsage, ToolCall};

/// Split a request into `instructions` and the `input` array.
pub fn split_instructions(request: &ChatRequest) -> (Option<String>, Vec<Value>) {
    let mut instructions: Vec<String> = Vec::new();
    let mut input: Vec<Value> = Vec::new();
    for message in &request.messages {
        if message.role == MessageRole::System {
            instructions.push(content_to_text(&message.content));
            continue;
        }
        if message.role == MessageRole::Tool {
            let Some(call_id) = message.tool_call_id.as_deref() else {
                // A result with no correlation id cannot be paired; dropping it keeps
                // the request valid instead of sending an unusable item.
                continue;
            };
            input.push(json!({
                "type": "function_call_output",
                "call_id": call_id,
                "output": content_to_text(&message.content),
            }));
            continue;
        }
        for call in message.tool_calls.iter().flatten() {
            input.push(json!({
                "type": "function_call",
                "call_id": call.id,
                "name": call.name,
                "arguments": call.arguments,
            }));
        }
        let text = content_to_text(&message.content);
        if !text.is_empty() {
            input.push(json!({
                "role": if message.role == MessageRole::Assistant { "assistant" } else { "user" },
                "content": text,
            }));
        }
    }
    let joined = instructions.join("\n\n");
    (Some(joined).filter(|text| !text.is_empty()), input)
}

/// `tool_choice` in the spellings the Responses API accepts.
pub fn tool_choice_wire(choice: Option<&wp_types::ToolChoice>) -> Option<Value> {
    choice.map(|choice| match choice {
        wp_types::ToolChoice::Keyword(keyword) => json!(match keyword {
            wp_types::ToolChoiceKeyword::Auto => "auto",
            wp_types::ToolChoiceKeyword::None => "none",
            wp_types::ToolChoiceKeyword::Required => "required",
        }),
        wp_types::ToolChoice::Named { name } => json!({"type": "function", "name": name}),
    })
}

/// The request body. `session` distinguishes the two credential kinds: `reasoning` is only
/// valid on the ChatGPT path and `max_output_tokens` only on the platform API.
pub fn request_body(request: &ChatRequest, session: bool) -> Value {
    let (instructions, input) = split_instructions(request);
    let mut body = json!({
        "model": request.model,
        "input": input,
        "store": false,
        "stream": true,
        "include": ["reasoning.encrypted_content"],
    });
    if let Some(instructions) = instructions {
        body["instructions"] = json!(instructions);
    }
    /*
     * The summary has to be ASKED for: `include` alone yields no summary frames at all.
     * Scoped to the session path because every model that path can reach is a reasoning
     * model, while an API-key account may name any model and the platform API answers 400
     * to `reasoning` on a non-reasoning one.
     */
    if session {
        let mut reasoning = json!({ "summary": "auto" });
        if let Some(effort) = request.reasoning_effort.as_deref() {
            reasoning["effort"] = json!(effort);
        }
        body["reasoning"] = reasoning;
    }
    // `max_output_tokens` answers `400 Unsupported parameter` on the ChatGPT backend.
    if let Some(max_tokens) = request.max_tokens.filter(|_| !session) {
        body["max_output_tokens"] = json!(max_tokens);
    }
    if let Some(temperature) = request.temperature {
        body["temperature"] = json!(temperature);
    }
    if let Some(tools) = request.tools.as_deref().filter(|tools| !tools.is_empty()) {
        // The FLAT shape; `crate::headers::tool_shape` is the one place that decides it.
        body["tools"] = json!(crate::headers::render_tools(
            wp_types::ProviderName::Codex,
            tools
        ));
    }
    if let Some(choice) = tool_choice_wire(request.tool_choice.as_ref()) {
        body["tool_choice"] = choice;
    }
    body
}

/// A `usage` envelope.
pub fn usage_of(raw: Option<&Value>) -> TokenUsage {
    let Some(raw) = raw else {
        return TokenUsage::default();
    };
    let input = raw.get("input_tokens").and_then(Value::as_u64).unwrap_or(0) as u32;
    let output = raw.get("output_tokens").and_then(Value::as_u64).unwrap_or(0) as u32;
    TokenUsage {
        input_tokens: input,
        output_tokens: output,
        total_tokens: raw
            .get("total_tokens")
            .and_then(Value::as_u64)
            .map_or(input.saturating_add(output), |total| total as u32),
        cache_read_tokens: Some(
            raw.pointer("/input_tokens_details/cached_tokens")
                .and_then(Value::as_u64)
                .unwrap_or(0) as u32,
        ),
        cache_write_tokens: Some(0),
    }
}

/// One `function_call` item as the shared [`ToolCall`] shape.
pub fn call_of(item: &Value, index: u64) -> ToolCall {
    ToolCall {
        id: item
            .get("call_id")
            .or_else(|| item.get("id"))
            .and_then(Value::as_str)
            .map_or_else(|| format!("call_{index}"), str::to_owned),
        name: item
            .get("name")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_owned(),
        arguments: item
            .get("arguments")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_owned(),
    }
}

/// The `finishReason` a completed response implies: `tool_calls` when a call was made,
/// because reporting `stop` turns the agent loop into a no-op with an empty reply.
pub fn finished_with(output: Option<&Value>) -> FinishReason {
    let called = output
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .any(|item| item.get("type").and_then(Value::as_str) == Some("function_call"));
    if called {
        FinishReason::ToolCalls
    } else {
        FinishReason::Stop
    }
}

/// Map one streaming event onto the normalized vocabulary.
///
/// `response.completed` yields nothing here: it carries the identity and the usage, which
/// the caller assembles into a single authoritative `Done`.
pub fn stream_events(event: &Value) -> Vec<StreamEvent> {
    let kind = event.get("type").and_then(Value::as_str).unwrap_or_default();
    match kind {
        "response.output_item.added" => {
            let item = event.get("item").cloned().unwrap_or(Value::Null);
            if item.get("type").and_then(Value::as_str) != Some("function_call") {
                return Vec::new();
            }
            let index = event.get("output_index").and_then(Value::as_u64).unwrap_or(0);
            let call = call_of(&item, index);
            vec![StreamEvent::ToolCall {
                index: index as u32,
                id: Some(call.id),
                name: Some(call.name),
                // The backend normally sends the arguments only as deltas, but when it
                // inlines them here they must not be dropped.
                arguments_delta: Some(call.arguments).filter(|arguments| !arguments.is_empty()),
            }]
        }
        "response.function_call_arguments.delta" => event
            .get("delta")
            .and_then(Value::as_str)
            .map(|delta| {
                vec![StreamEvent::ToolCall {
                    index: event.get("output_index").and_then(Value::as_u64).unwrap_or(0) as u32,
                    id: None,
                    name: None,
                    arguments_delta: Some(delta.to_owned()),
                }]
            })
            .unwrap_or_default(),
        "response.output_text.delta" => event
            .get("delta")
            .and_then(Value::as_str)
            .map(|delta| {
                vec![StreamEvent::Text {
                    delta: delta.to_owned(),
                }]
            })
            .unwrap_or_default(),
        "response.reasoning_summary_text.delta" | "response.reasoning_text.delta" => event
            .get("delta")
            .and_then(Value::as_str)
            // The backend opens a summary part with an empty delta; forwarding it emits a
            // zero-length frame on every stream.
            .filter(|delta| !delta.is_empty())
            .map(|delta| {
                vec![StreamEvent::Reasoning {
                    delta: delta.to_owned(),
                }]
            })
            .unwrap_or_default(),
        _ => Vec::new(),
    }
}

/// Folds stream events into one buffered response.
///
/// Lives here rather than in the adapter because Codex has **no buffered mode**: `chat()`
/// reads the same SSE the stream does, so the two paths cannot disagree about what the wire
/// said. The accumulator is the only thing that differs between them.
#[derive(Default)]
pub struct Accumulator {
    /// The visible answer so far.
    pub content: String,
    /// Calls keyed by output index, which is also the order they were announced in.
    pub calls: BTreeMap<u32, ToolCall>,
}

impl Accumulator {
    /// Fold a batch of mapped events in.
    pub fn absorb(&mut self, events: Vec<StreamEvent>) {
        for event in events {
            match event {
                StreamEvent::Text { delta } => self.content.push_str(&delta),
                StreamEvent::ToolCall {
                    index,
                    id,
                    name,
                    arguments_delta,
                } => {
                    let call = self.calls.entry(index).or_insert_with(|| ToolCall {
                        id: String::new(),
                        name: String::new(),
                        arguments: String::new(),
                    });
                    // The id and name arrive on the first fragment only, so a later `None`
                    // must never clear them.
                    if let Some(id) = id {
                        call.id = id;
                    }
                    if let Some(name) = name {
                        call.name = name;
                    }
                    if let Some(delta) = arguments_delta {
                        call.arguments.push_str(&delta);
                    }
                }
                _ => {}
            }
        }
    }

    /// The calls, in announcement order.
    pub fn into_calls(self) -> Vec<ToolCall> {
        self.calls.into_values().collect()
    }
}

/// Add calls that only appear in the completed response's `output` array.
///
/// A call already accumulated is left alone, so its streamed arguments win.
pub fn absorb_completed(accumulator: &mut Accumulator, response: &Value) {
    for (index, item) in response
        .get("output")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .enumerate()
    {
        if item.get("type").and_then(Value::as_str) != Some("function_call") {
            continue;
        }
        accumulator
            .calls
            .entry(index as u32)
            .or_insert_with(|| call_of(item, index as u64));
    }
}
