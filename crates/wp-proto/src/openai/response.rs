//! The buffered `/v1/chat/completions` body.
//!
//! Built to the shape OpenAI clients parse, plus this gateway's `waypoint`
//! extension (which provider served it, and how long it took). Two details are
//! client-visible:
//!
//! - **`content` is `null`, not `""`, for a turn that only called tools.** A
//!   client that reads `""` as an answer prints an empty reply instead of running
//!   the call.
//! - **`cache_read_input_tokens` is always present**, `0` when nothing was cached,
//!   because a strict SDK distinguishes an absent field from a zero.
//!
//! It does not own the streaming body ([`crate::openai::chunk`]) or a quick answer
//! (which the route renders itself, with zero usage and
//! `waypoint.provider: "quick-answer"`, because no model ran).

use serde_json::{json, Value};
use wp_types::ChatResponse;

use crate::openai::finish_reason;

/// Render a completed generation as an OpenAI chat completion.
///
/// `created` is Unix **seconds**, supplied by the caller: this crate holds no
/// clock, which is what keeps every renderer a pure function.
pub fn render_response(r: &ChatResponse, created: i64) -> Value {
    let calls = r.tool_calls.as_deref().unwrap_or_default();
    let mut message = json!({"role": "assistant"});
    message["content"] = if calls.is_empty() {
        Value::from(r.content.clone())
    } else {
        Value::Null
    };
    if !calls.is_empty() {
        message["tool_calls"] = calls
            .iter()
            .map(|call| {
                json!({
                    "id": call.id,
                    "type": "function",
                    "function": { "name": call.name, "arguments": call.arguments },
                })
            })
            .collect();
    }

    json!({
        "id": r.id,
        "object": "chat.completion",
        "created": created,
        "model": r.model,
        "choices": [{
            "index": 0,
            "message": message,
            "finish_reason": finish_reason(r.finish_reason),
        }],
        "usage": {
            "prompt_tokens": r.usage.input_tokens,
            "completion_tokens": r.usage.output_tokens,
            "total_tokens": r.usage.total_tokens,
            "cache_read_input_tokens": r.usage.cache_read_tokens.unwrap_or(0),
        },
        "waypoint": {
            "provider": serde_json::to_value(r.provider).unwrap_or(Value::Null),
            "latency_ms": r.latency_ms,
        },
    })
}
