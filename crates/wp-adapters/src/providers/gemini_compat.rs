//! Mapping for Gemini's `GenerateContent` wire format.
//!
//! Split from [`crate::providers::google`] for the 300-line budget, and because three
//! mappings here are what a route that never sees them drops silently:
//!
//! - **`thought: true` parts are reasoning, not text.** Gemini 2.5+ sends the model's
//!   scratchpad as ordinary parts with that flag; folding them into the answer shows a
//!   user the model's private working.
//! - **`functionCall` parts arrive COMPLETE.** Unlike OpenAI's `arguments` deltas, one
//!   event carries the whole call, so the `index`-keyed accumulator gets its arguments in
//!   a single fragment.
//! - **Usage arrives on the last frames**, so an early frame with partial counts must not
//!   win; the caller keeps the last one it saw.

use serde_json::{json, Value};
use wp_types::{FinishReason, StreamEvent, TokenUsage};

/// One chunk's parts mapped onto the shared vocabulary.
///
/// `tool_index` is threaded so several calls in one turn keep distinct indices.
pub fn part_events(chunk: &Value, tool_index: &mut u32) -> Vec<StreamEvent> {
    let mut events = Vec::new();
    let parts = chunk
        .pointer("/candidates/0/content/parts")
        .and_then(Value::as_array);
    for part in parts.into_iter().flatten() {
        if let Some(text) = part.get("text").and_then(Value::as_str) {
            if !text.is_empty() {
                if part.get("thought").and_then(Value::as_bool) == Some(true) {
                    events.push(StreamEvent::Reasoning {
                        delta: text.to_owned(),
                    });
                } else {
                    events.push(StreamEvent::Text {
                        delta: text.to_owned(),
                    });
                }
            }
        }
        let Some(call) = part.get("functionCall").filter(|call| !call.is_null()) else {
            continue;
        };
        let Some(name) = call.get("name").and_then(Value::as_str) else {
            continue;
        };
        events.push(StreamEvent::ToolCall {
            index: *tool_index,
            id: Some(format!("gemini-call-{}", *tool_index + 1)),
            name: Some(name.to_owned()),
            // Complete, not a fragment.
            arguments_delta: Some(
                call.get("args")
                    .cloned()
                    .unwrap_or_else(|| json!({}))
                    .to_string(),
            ),
        });
        *tool_index += 1;
    }
    events
}

/// A `usageMetadata` envelope.
pub fn usage_of(meta: Option<&Value>) -> TokenUsage {
    let Some(meta) = meta else {
        return TokenUsage::default();
    };
    let input = meta.get("promptTokenCount").and_then(Value::as_u64).unwrap_or(0) as u32;
    let output = meta
        .get("candidatesTokenCount")
        .and_then(Value::as_u64)
        .unwrap_or(0) as u32;
    TokenUsage {
        input_tokens: input,
        output_tokens: output,
        total_tokens: meta
            .get("totalTokenCount")
            .and_then(Value::as_u64)
            .map_or(input.saturating_add(output), |total| total as u32),
        cache_read_tokens: Some(
            meta.get("cachedContentTokenCount")
                .and_then(Value::as_u64)
                .unwrap_or(0) as u32,
        ),
        cache_write_tokens: Some(0),
    }
}

/// The upstream `finishReason` onto the shared union.
pub fn finish_reason(raw: Option<&str>) -> FinishReason {
    match raw {
        Some("MAX_TOKENS") => FinishReason::Length,
        Some("SAFETY") | Some("PROHIBITED_CONTENT") | Some("BLOCKLIST") => FinishReason::ContentFilter,
        _ => FinishReason::Stop,
    }
}
