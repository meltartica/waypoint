//! Anthropic Messages request body → [`ChatRequest`].
//!
//! Two structural differences from the OpenAI surface drive this parser:
//!
//! - An assistant turn carries `tool_use` **blocks**, which become
//!   [`Message::tool_calls`] with `input` re-serialized to a JSON string (the
//!   normalized form holds the model's text, not a parsed object).
//! - Tool results arrive as `tool_result` blocks inside a **user** message, which
//!   become discrete `role: "tool"` messages carrying `tool_call_id`. A turn that
//!   contains any `tool_result` block is consumed as results only — its other
//!   blocks are not also sent as user text.

use serde_json::Value;
use wp_types::{
    ChatRequest, Message, MessageRole, ToolCall, ToolChoice, ToolChoiceKeyword, ToolDefinition,
};

use crate::wire::{json_text, message};

/// Parse a `/v1/messages` body.
///
/// # Errors
///
/// A static message ending up in the Anthropic envelope with a 400. `max_tokens`
/// is required by this protocol, so a body without it is refused rather than
/// defaulted: a silent default is a bill the caller did not ask for.
pub fn parse_request(body: &Value) -> Result<ChatRequest, &'static str> {
    let Some(model) = body.get("model").and_then(Value::as_str) else {
        return Err("model and max_tokens (integer) are required.");
    };
    let Some(max_tokens) = body.get("max_tokens").and_then(crate::wire::json_u32) else {
        return Err("model and max_tokens (integer) are required.");
    };

    let messages = parse_messages(body.get("system"), body.get("messages"))?;
    if messages.is_empty() {
        return Err("messages must contain at least one entry.");
    }

    Ok(ChatRequest {
        model: model.to_owned(),
        messages,
        max_tokens: Some(max_tokens),
        temperature: body.get("temperature").and_then(crate::wire::json_f32),
        top_p: body.get("top_p").and_then(crate::wire::json_f32),
        stream: body.get("stream").and_then(Value::as_bool),
        stop: string_list(body.get("stop_sequences")),
        frequency_penalty: None,
        presence_penalty: None,
        seed: None,
        tools: parse_tools(body.get("tools")),
        tool_choice: parse_tool_choice(body.get("tool_choice")),
        mcp: body.get("mcp").and_then(Value::as_bool),
        mcp_servers: string_list(body.get("mcp_servers")),
        web_search: None,
        python: None,
        reasoning_effort: None,
    })
}

/// A JSON array of strings, if present.
fn string_list(raw: Option<&Value>) -> Option<Vec<String>> {
    let arr = raw?.as_array()?;
    Some(
        arr.iter()
            .filter_map(Value::as_str)
            .map(str::to_owned)
            .collect(),
    )
}

/// System prompt (a string or text blocks), then the turns.
fn parse_messages(system: Option<&Value>, raw: Option<&Value>) -> Result<Vec<Message>, &'static str> {
    let mut out = Vec::new();
    let system_text = match system {
        Some(Value::String(s)) => s.clone(),
        Some(other) => flatten(Some(other)),
        None => String::new(),
    };
    if !system_text.is_empty() {
        out.push(message(MessageRole::System, system_text.into()));
    }

    let Some(arr) = raw.and_then(Value::as_array) else {
        return Ok(out);
    };
    for entry in arr {
        let blocks = entry.get("content").and_then(Value::as_array);
        if let Some(results) = blocks.and_then(|b| tool_results(b)) {
            out.extend(results);
            continue;
        }
        let role = if entry.get("role").and_then(Value::as_str) == Some("assistant") {
            MessageRole::Assistant
        } else {
            MessageRole::User
        };
        let text = flatten(entry.get("content"));
        let calls = blocks.and_then(|b| tool_uses(b));
        if let Some(calls) = calls {
            let mut msg = message(role, text.into());
            msg.tool_calls = Some(calls);
            out.push(msg);
        } else if !text.is_empty() {
            out.push(message(role, text.into()));
        }
    }
    Ok(out)
}

/// `tool_result` blocks, as discrete tool messages. `None` when there are none.
fn tool_results(blocks: &[Value]) -> Option<Vec<Message>> {
    let results: Vec<Message> = blocks
        .iter()
        .filter(|b| b.get("type").and_then(Value::as_str) == Some("tool_result"))
        .map(|b| {
            let mut msg = message(MessageRole::Tool, flatten(b.get("content")).into());
            msg.tool_call_id = Some(
                b.get("tool_use_id")
                    .and_then(Value::as_str)
                    .unwrap_or_default()
                    .to_owned(),
            );
            msg
        })
        .collect();
    if results.is_empty() {
        None
    } else {
        Some(results)
    }
}

/// `tool_use` blocks, as replayed calls. `None` when there are none.
fn tool_uses(blocks: &[Value]) -> Option<Vec<ToolCall>> {
    let calls: Vec<ToolCall> = blocks
        .iter()
        .filter(|b| b.get("type").and_then(Value::as_str) == Some("tool_use"))
        .enumerate()
        .map(|(i, b)| ToolCall {
            id: b
                .get("id")
                .and_then(Value::as_str)
                .map(str::to_owned)
                .unwrap_or_else(|| format!("call_{i}")),
            name: b
                .get("name")
                .and_then(Value::as_str)
                .unwrap_or_default()
                .to_owned(),
            arguments: json_text(&b.get("input").cloned().unwrap_or_else(|| Value::Object(Default::default()))),
        })
        .collect();
    if calls.is_empty() {
        None
    } else {
        Some(calls)
    }
}

/// Flatten a content value to text: strings as-is, `text` blocks verbatim,
/// `tool_result` blocks by their own body, everything else dropped.
///
/// Joined with a newline so two text blocks stay two lines instead of running
/// together into one sentence the model never wrote.
fn flatten(content: Option<&Value>) -> String {
    match content {
        Some(Value::String(s)) => s.clone(),
        Some(Value::Array(blocks)) => blocks
            .iter()
            .map(|block| match block {
                Value::String(s) => s.clone(),
                other => match other.get("type").and_then(Value::as_str) {
                    Some("text") => other
                        .get("text")
                        .and_then(Value::as_str)
                        .unwrap_or_default()
                        .to_owned(),
                    Some("tool_result") => flatten(other.get("content")),
                    _ => String::new(),
                },
            })
            .filter(|s| !s.is_empty())
            .collect::<Vec<_>>()
            .join("\n"),
        _ => String::new(),
    }
}

/// Tools: `input_schema` is the JSON Schema OpenAI calls `parameters`.
fn parse_tools(raw: Option<&Value>) -> Option<Vec<ToolDefinition>> {
    let arr = raw?.as_array()?;
    let tools: Vec<ToolDefinition> = arr
        .iter()
        .filter_map(|t| {
            let name = t.get("name").and_then(Value::as_str)?;
            Some(ToolDefinition {
                name: name.to_owned(),
                description: t
                    .get("description")
                    .and_then(Value::as_str)
                    .map(str::to_owned),
                parameters: t.get("input_schema").cloned(),
            })
        })
        .collect();
    if tools.is_empty() {
        None
    } else {
        Some(tools)
    }
}

/// `auto | none | any | tool`. `any` is Anthropic's "at least one call" and maps
/// onto the normalized `required`.
fn parse_tool_choice(raw: Option<&Value>) -> Option<ToolChoice> {
    let tc = raw?;
    match tc.get("type").and_then(Value::as_str)? {
        "auto" => Some(ToolChoice::Keyword(ToolChoiceKeyword::Auto)),
        "none" => Some(ToolChoice::Keyword(ToolChoiceKeyword::None)),
        "any" => Some(ToolChoice::Keyword(ToolChoiceKeyword::Required)),
        "tool" => tc.get("name").and_then(Value::as_str).map(|name| {
            ToolChoice::Named {
                name: name.to_owned(),
            }
        }),
        _ => None,
    }
}
