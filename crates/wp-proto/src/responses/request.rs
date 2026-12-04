//! Responses request body → [`ChatRequest`].
//!
//! `input` is the interesting part: it may be a plain string, or an array of items
//! mixing `message`, `function_call_output` and `function_call`. A replayed
//! assistant turn is a `function_call` item, and its result comes back as a
//! separate `function_call_output` item — so the normalized conversation needs the
//! call and the result re-joined by `call_id`, which is what
//! [`Message::tool_call_id`] exists for.
//!
//! Items of any other `type` are skipped rather than rejected (reasoning items are
//! the common case); a client replaying its own history must not have the request
//! refused over an item this gateway does not model.

use serde_json::Value;
use wp_types::{
    ChatRequest, Message, MessageContent, MessageRole, ToolCall, ToolChoice, ToolChoiceKeyword,
    ToolDefinition,
};

use crate::wire::{json_text, message};

/// Parse a `/v1/responses` body.
///
/// # Errors
///
/// A static message for the OpenAI envelope with a 400: no model, or an `input`
/// that produced no turns at all.
pub fn parse_request(body: &Value) -> Result<ChatRequest, &'static str> {
    let Some(model) = body.get("model").and_then(Value::as_str) else {
        return Err("model is required.");
    };

    let messages = parse_messages(body.get("instructions"), body.get("input"));
    if messages.is_empty() {
        return Err("input must contain at least one message.");
    }

    // Responses uses `max_output_tokens`; `max_tokens` is accepted too because
    // several OpenAI-compatible clients still send the older name.
    let max_tokens = body
        .get("max_output_tokens")
        .and_then(crate::wire::json_u32)
        .or_else(|| body.get("max_tokens").and_then(crate::wire::json_u32));

    Ok(ChatRequest {
        model: model.to_owned(),
        messages,
        max_tokens,
        temperature: body.get("temperature").and_then(crate::wire::json_f32),
        top_p: body.get("top_p").and_then(crate::wire::json_f32),
        stream: body.get("stream").and_then(Value::as_bool),
        stop: None,
        frequency_penalty: None,
        presence_penalty: None,
        seed: None,
        tools: parse_tools(body.get("tools")),
        tool_choice: parse_tool_choice(body.get("tool_choice")),
        mcp: body.get("mcp").and_then(Value::as_bool),
        mcp_servers: None,
        web_search: None,
        python: None,
        reasoning_effort: None,
    })
}

/// Instructions (system), then the input items.
fn parse_messages(instructions: Option<&Value>, input: Option<&Value>) -> Vec<Message> {
    let mut out = Vec::new();
    if let Some(text) = instructions.and_then(Value::as_str) {
        if !text.is_empty() {
            out.push(message(MessageRole::System, MessageContent::from(text)));
        }
    }
    let Some(items) = input else {
        return out;
    };
    if let Some(text) = items.as_str() {
        if !text.is_empty() {
            out.push(message(MessageRole::User, MessageContent::from(text)));
        }
        return out;
    }
    for item in items.as_array().into_iter().flatten() {
        match item.get("type").and_then(Value::as_str) {
            Some("function_call_output") => out.push(tool_output(item)),
            Some("function_call") => out.push(replayed_call(item)),
            // A `message` item, or one with no `type` at all.
            Some("message") | None => {
                if let Some(msg) = text_message(item) {
                    out.push(msg);
                }
            }
            // Reasoning and hosted-tool items are not modelled; skipping them is
            // what lets a client replay its own history unchanged.
            _ => {}
        }
    }
    out
}

/// A `function_call_output` item: the result of a call, as a tool message.
fn tool_output(item: &Value) -> Message {
    let output = match item.get("output") {
        Some(Value::String(s)) => s.clone(),
        Some(other) => json_text(other),
        None => String::new(),
    };
    let mut msg = message(MessageRole::Tool, MessageContent::from(output));
    msg.tool_call_id = Some(
        item.get("call_id")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_owned(),
    );
    msg
}

/// A `function_call` item: the assistant's own call, replayed.
///
/// The arguments stay the model's own string when it is one; a client that sent a
/// structured object gets it re-serialized, which is the only way the normalized
/// shape can hold both.
fn replayed_call(item: &Value) -> Message {
    let id = item
        .get("call_id")
        .and_then(Value::as_str)
        .or_else(|| item.get("id").and_then(Value::as_str))
        .unwrap_or("call_0");
    let arguments = match item.get("arguments") {
        Some(Value::String(s)) => s.clone(),
        Some(other) => json_text(other),
        None => "{}".to_owned(),
    };
    let mut msg = message(MessageRole::Assistant, MessageContent::Text(String::new()));
    msg.tool_calls = Some(vec![ToolCall {
        id: id.to_owned(),
        name: item
            .get("name")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_owned(),
        arguments,
    }]);
    msg
}

/// A `message` item whose content is a string or an array of blocks.
fn text_message(item: &Value) -> Option<Message> {
    let role = match item.get("role").and_then(Value::as_str) {
        Some("assistant") => MessageRole::Assistant,
        Some("system") => MessageRole::System,
        _ => MessageRole::User,
    };
    let text = match item.get("content") {
        Some(Value::String(s)) => s.clone(),
        Some(Value::Array(blocks)) => blocks
            .iter()
            .map(|b| match b {
                Value::String(s) => s.clone(),
                other => other
                    .get("text")
                    .and_then(Value::as_str)
                    .unwrap_or_default()
                    .to_owned(),
            })
            .filter(|s| !s.is_empty())
            .collect::<Vec<_>>()
            .join("\n"),
        _ => String::new(),
    };
    if text.is_empty() {
        None
    } else {
        Some(message(role, MessageContent::from(text)))
    }
}

/// Tools use the **flat** Responses shape `{type:"function", name, parameters}`.
///
/// The nested Chat-Completions shape is not accepted: forwarding it produces a tool
/// with no name, so the model is offered a tool it cannot call and simply does not
/// (a silent wrong answer, not a 400).
fn parse_tools(raw: Option<&Value>) -> Option<Vec<ToolDefinition>> {
    let arr = raw?.as_array()?;
    let tools: Vec<ToolDefinition> = arr
        .iter()
        .filter(|t| t.get("type").and_then(Value::as_str) == Some("function"))
        .filter_map(|t| {
            let name = t.get("name").and_then(Value::as_str)?;
            Some(ToolDefinition {
                name: name.to_owned(),
                description: t
                    .get("description")
                    .and_then(Value::as_str)
                    .map(str::to_owned),
                parameters: t.get("parameters").cloned(),
            })
        })
        .collect();
    if tools.is_empty() {
        None
    } else {
        Some(tools)
    }
}

/// `"auto" | "none" | "required"`, or a named function.
fn parse_tool_choice(raw: Option<&Value>) -> Option<ToolChoice> {
    match raw? {
        Value::String(word) => match word.as_str() {
            "auto" => Some(ToolChoice::Keyword(ToolChoiceKeyword::Auto)),
            "none" => Some(ToolChoice::Keyword(ToolChoiceKeyword::None)),
            "required" => Some(ToolChoice::Keyword(ToolChoiceKeyword::Required)),
            _ => None,
        },
        Value::Object(map) => map
            .get("name")
            .and_then(Value::as_str)
            .map(|name| ToolChoice::Named {
                name: name.to_owned(),
            }),
        _ => None,
    }
}
