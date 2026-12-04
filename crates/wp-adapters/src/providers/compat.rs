//! Mapping for the OpenAI Chat Completions wire format.
//!
//! Ported from `packages/adapters/src/openai-compat.ts`. Providers that speak this
//! format (`openai`, `deepseek`, `groq`, `mistral`, `xiaomi_mimo`, `opencode_*`)
//! differ only in auth, base URL and three booleans, so the tool/message
//! translation is identical and lives here.
//!
//! Four mappings are load-bearing:
//!
//! - **`content` is `null`, not `""`, on an assistant turn that only called
//!   tools.** An empty string is a message the model thinks it already sent.
//! - **Reasoning arrives under three names.** This is an OpenAI-*compatible*
//!   surface and each implementation invented its own field: DeepSeek uses
//!   `reasoning_content`, OpenRouter and others use `reasoning`, some emit
//!   `thinking`. All are accepted rather than betting on one, and all map to
//!   `reasoning`, never to `text` — a scratchpad folded into the answer is a
//!   privacy bug that compiles.
//! - **Tool arguments stay a string.** Models emit invalid JSON often enough that
//!   parsing is the caller's decision; a failed parse here would silently turn a
//!   real call into a call with no arguments.
//! - **`finish_reason: "function_call"` is `tool_calls`.** The legacy spelling is
//!   still emitted by some compatible servers, and treating it as `stop` ends the
//!   agent loop with an empty reply.

use serde_json::{json, Value};
use wp_types::{
    content_to_text, ChatRequest, ContentPart, FinishReason, Message, MessageContent, MessageRole,
    TokenUsage, ToolCall,
};

/// Map a message body to OpenAI's content shape.
///
/// A plain string passes through byte-identically; only a multimodal body becomes
/// the parts array, and images use `image_url` with an inline data URL because the
/// gateway hands adapters bytes it already holds, never a hosted URL.
pub fn content_to_wire(content: &MessageContent, vision: bool) -> Value {
    match content {
        MessageContent::Text(text) => json!(text),
        MessageContent::Parts(parts) if vision => json!(parts
            .iter()
            .map(|part| match part {
                ContentPart::Text { text } => json!({"type": "text", "text": text}),
                ContentPart::Image { mime_type, data } => json!({
                    "type": "image_url",
                    "image_url": { "url": format!("data:{mime_type};base64,{data}") },
                }),
            })
            .collect::<Vec<_>>()),
        // A provider without vision still needs the role and the words;
        // `content_to_text` drops the images rather than failing the request.
        MessageContent::Parts(_) => json!(content_to_text(content)),
    }
}

/// Map the conversation onto OpenAI's message shapes.
pub fn messages(request: &ChatRequest, vision: bool) -> Vec<Value> {
    request
        .messages
        .iter()
        .map(|message| message_to_wire(message, vision))
        .collect()
}

fn message_to_wire(message: &Message, vision: bool) -> Value {
    match message.role {
        MessageRole::Tool => json!({
            "role": "tool",
            "content": content_to_wire(&message.content, vision),
            // The correlation id, not the tool name: two parallel calls to the
            // same tool are told apart only by this.
            "tool_call_id": message.tool_call_id.clone().unwrap_or_default(),
        }),
        MessageRole::Assistant if message.tool_calls.as_ref().is_some_and(|calls| !calls.is_empty()) => {
            json!({
                "role": "assistant",
                "content": assistant_content(message, vision),
                "tool_calls": message
                    .tool_calls
                    .as_ref()
                    .map(|calls| {
                        calls
                            .iter()
                            .map(|call| {
                                json!({
                                    "id": call.id,
                                    "type": "function",
                                    "function": { "name": call.name, "arguments": call.arguments },
                                })
                            })
                            .collect::<Vec<_>>()
                    })
                    .unwrap_or_default(),
            })
        }
        _ => json!({
            "role": role_name(message.role),
            "content": content_to_wire(&message.content, vision),
        }),
    }
}

/// An assistant turn's content: `null` when it only requested tools.
fn assistant_content(message: &Message, vision: bool) -> Value {
    let text = content_to_text(&message.content);
    if text.is_empty() {
        Value::Null
    } else {
        content_to_wire(&message.content, vision)
    }
}

const fn role_name(role: MessageRole) -> &'static str {
    match role {
        MessageRole::System => "system",
        MessageRole::User => "user",
        MessageRole::Assistant => "assistant",
        MessageRole::Tool => "tool",
    }
}

/// Normalize `finish_reason`.
pub fn finish_reason(raw: Option<&str>) -> FinishReason {
    match raw {
        Some("length") => FinishReason::Length,
        Some("content_filter") => FinishReason::ContentFilter,
        Some("tool_calls") | Some("function_call") => FinishReason::ToolCalls,
        _ => FinishReason::Stop,
    }
}

/// Read the model's requested tool calls, keeping `arguments` raw.
pub fn tool_calls(raw: Option<&Value>) -> Option<Vec<ToolCall>> {
    let entries = raw?.as_array()?;
    let mut calls = Vec::new();
    for (position, entry) in entries.iter().enumerate() {
        let Some(function) = entry.get("function") else {
            continue;
        };
        let Some(name) = function.get("name").and_then(Value::as_str) else {
            continue;
        };
        let arguments = match function.get("arguments") {
            Some(Value::String(text)) => text.clone(),
            // Some compatible servers send an object; the shared shape is a
            // string, so it is re-serialized rather than dropped.
            Some(other) => other.to_string(),
            None => "{}".to_owned(),
        };
        let id = entry
            .get("id")
            .and_then(Value::as_str)
            .map_or_else(|| format!("call_{position}"), str::to_owned);
        calls.push(ToolCall {
            id,
            name: name.to_owned(),
            arguments,
        });
    }
    (!calls.is_empty()).then_some(calls)
}

/// Read a `usage` envelope.
///
/// Cache counters are a SUBSET of `prompt_tokens`; whether to subtract them is
/// `pricing.ts`'s decision, not this adapter's, so both are reported and neither is
/// folded in.
pub fn usage(raw: Option<&Value>) -> TokenUsage {
    let Some(raw) = raw else {
        return TokenUsage::default();
    };
    let input = raw.get("prompt_tokens").and_then(Value::as_u64).unwrap_or(0) as u32;
    let output = raw
        .get("completion_tokens")
        .and_then(Value::as_u64)
        .unwrap_or(0) as u32;
    let cached = raw
        .pointer("/prompt_tokens_details/cached_tokens")
        .and_then(Value::as_u64)
        .unwrap_or(0) as u32;
    TokenUsage {
        input_tokens: input,
        output_tokens: output,
        total_tokens: raw
            .get("total_tokens")
            .and_then(Value::as_u64)
            .map_or(input.saturating_add(output), |total| total as u32),
        cache_read_tokens: Some(cached),
        cache_write_tokens: Some(0),
    }
}

/// Reasoning text under any of the spellings in the wild.
pub fn reasoning_delta(delta: &Value) -> Option<&str> {
    ["reasoning_content", "reasoning", "thinking"]
        .iter()
        .find_map(|field| delta.get(*field).and_then(Value::as_str))
        .filter(|text| !text.is_empty())
}

/// Map one stream chunk onto normalized events.
///
/// Note the `stream_options: {include_usage: true}` prerequisite: without it OpenAI
/// sends no usage in the stream at all, which is why the buffered fallback path has
/// to estimate.
pub fn stream_events(chunk: &Value) -> Vec<wp_types::StreamEvent> {
    use wp_types::StreamEvent;
    let mut events = Vec::new();
    let choice = chunk.pointer("/choices/0");
    let delta = choice.and_then(|choice| choice.get("delta"));
    if let Some(text) = delta.and_then(|delta| delta.get("content")).and_then(Value::as_str) {
        if !text.is_empty() {
            events.push(StreamEvent::Text {
                delta: text.to_owned(),
            });
        }
    }
    if let Some(reasoning) = delta.and_then(reasoning_delta) {
        events.push(StreamEvent::Reasoning {
            delta: reasoning.to_owned(),
        });
    }
    if let Some(calls) = delta.and_then(|delta| delta.get("tool_calls")).and_then(Value::as_array) {
        for call in calls {
            let index = call.get("index").and_then(Value::as_u64).unwrap_or(0) as u32;
            let function = call.get("function");
            events.push(StreamEvent::ToolCall {
                index,
                id: call.get("id").and_then(Value::as_str).map(str::to_owned),
                name: function
                    .and_then(|function| function.get("name"))
                    .and_then(Value::as_str)
                    .map(str::to_owned),
                arguments_delta: function
                    .and_then(|function| function.get("arguments"))
                    .and_then(Value::as_str)
                    .map(str::to_owned),
            });
        }
    }
    // Usage arrives on a final chunk that carries no choices at all.
    if let Some(raw) = chunk.get("usage").filter(|value| !value.is_null()) {
        events.push(StreamEvent::Usage { usage: usage(Some(raw)) });
    }
    if let Some(reason) = choice
        .and_then(|choice| choice.get("finish_reason"))
        .and_then(Value::as_str)
    {
        events.push(StreamEvent::Done {
            finish_reason: finish_reason(Some(reason)),
            model: str_of(chunk, "model"),
            id: str_of(chunk, "id"),
            usage: None,
        });
    }
    events
}

fn str_of(value: &Value, field: &str) -> String {
    value
        .get(field)
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_owned()
}

