//! Ollama-compatible surface — **NDJSON, never SSE**.
//!
//! Ollama clients read one JSON object per line and have no SSE parser at all, so
//! an `event:`/`data:` frame is not a cosmetic difference: the client sees nothing
//! and the connection appears to hang. [`ndjson`] owns the line shapes.
//!
//! Three request facts from the route:
//!
//! - **Streaming is the default.** Absent `stream`, an Ollama client expects
//!   NDJSON; only an explicit `stream: false` means buffered. Contacting a provider
//!   first and discarding the result made nearly every Ollama request pay for a full
//!   buffered generation the caller never saw.
//! - **`/api/generate` takes a `prompt`**, not messages, and refuses without it.
//! - **`options` carries the sampling parameters** (`temperature`, `top_p`,
//!   `num_predict`, `stop`), not top-level fields.
//!
//! Model listings (`/api/tags`, `/api/version`, `/api/ps`, `/api/show`) are not here:
//! their bodies are built from the model catalogue, which is not request-in
//! rendering and needs a database this crate may not touch.

pub mod ndjson;

pub use ndjson::{render, render_chat, render_generate, render_generate_stream, stream, OllamaMeta};

use serde_json::Value;
use wp_types::{ChatRequest, Message, MessageRole, ToolDefinition};

use crate::wire::message;

/// Parse an `/api/chat` body.
///
/// # Errors
///
/// `"model is required."` or `"messages must contain at least one entry."`, both
/// answered in Ollama's own `{error}` envelope with a 400.
pub fn parse_chat(body: &Value) -> Result<ChatRequest, &'static str> {
    let Some(model) = body.get("model").and_then(Value::as_str) else {
        return Err("model is required.");
    };
    let messages = turns(body.get("messages"));
    if messages.is_empty() {
        return Err("messages must contain at least one entry.");
    }
    Ok(build(model, messages, body))
}

/// Parse an `/api/generate` body: one `prompt` becomes one user turn.
///
/// # Errors
///
/// `"model is required."` or `"prompt is required."`.
pub fn parse_generate(body: &Value) -> Result<ChatRequest, &'static str> {
    let Some(model) = body.get("model").and_then(Value::as_str) else {
        return Err("model is required.");
    };
    let prompt = body.get("prompt").and_then(Value::as_str).unwrap_or_default();
    if prompt.is_empty() {
        return Err("prompt is required.");
    }
    let turns = vec![message(MessageRole::User, prompt.into())];
    Ok(build(model, turns, body))
}

/// Shared body fields: sampling options, tools and the MCP opt-in.
fn build(model: &str, messages: Vec<Message>, body: &Value) -> ChatRequest {
    let options = body.get("options");
    let stream = body.get("stream").and_then(Value::as_bool).unwrap_or(true);
    ChatRequest {
        model: model.to_owned(),
        messages,
        max_tokens: options
            .and_then(|o| o.get("num_predict"))
            .and_then(crate::wire::json_u32),
        temperature: options
            .and_then(|o| o.get("temperature"))
            .and_then(crate::wire::json_f32),
        top_p: options
            .and_then(|o| o.get("top_p"))
            .and_then(crate::wire::json_f32),
        stream: Some(stream),
        stop: options
            .and_then(|o| o.get("stop"))
            .and_then(Value::as_array)
            .map(|a| a.iter().filter_map(Value::as_str).map(str::to_owned).collect()),
        frequency_penalty: None,
        presence_penalty: None,
        seed: None,
        tools: tools(body.get("tools")),
        tool_choice: None,
        mcp: body.get("mcp").and_then(Value::as_bool),
        mcp_servers: body
            .get("mcp_servers")
            .and_then(Value::as_array)
            .map(|a| a.iter().filter_map(Value::as_str).map(str::to_owned).collect()),
        web_search: None,
        python: None,
        reasoning_effort: None,
    }
}

/// Ollama messages carry a plain string body; a non-string or empty body is dropped
/// rather than sent as a blank turn.
fn turns(raw: Option<&Value>) -> Vec<Message> {
    let Some(arr) = raw.and_then(Value::as_array) else {
        return Vec::new();
    };
    arr.iter()
        .filter_map(|m| {
            let role = match m.get("role").and_then(Value::as_str) {
                Some("assistant") => MessageRole::Assistant,
                Some("system") => MessageRole::System,
                _ => MessageRole::User,
            };
            let content = m.get("content").and_then(Value::as_str).unwrap_or_default();
            if content.is_empty() {
                None
            } else {
                Some(message(role, content.into()))
            }
        })
        .collect()
}

/// Ollama tools are already the OpenAI `{type,function:{...}}` shape.
fn tools(raw: Option<&Value>) -> Option<Vec<ToolDefinition>> {
    let arr = raw?.as_array()?;
    let tools: Vec<ToolDefinition> = arr
        .iter()
        .filter_map(|t| t.get("function"))
        .filter_map(|f| {
            let name = f.get("name").and_then(Value::as_str)?;
            Some(ToolDefinition {
                name: name.to_owned(),
                description: f
                    .get("description")
                    .and_then(Value::as_str)
                    .map(str::to_owned),
                parameters: f.get("parameters").cloned(),
            })
        })
        .collect();
    if tools.is_empty() {
        None
    } else {
        Some(tools)
    }
}
