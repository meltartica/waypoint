//! OpenAI Chat Completions request body → [`ChatRequest`].
//!
//! Mirrors the route's own zod schema field for field, including what it
//! deliberately does **not** read: `top_p` and `stop` are absent from the OpenAI
//! schema (the adapter layer never receives them from this surface), and unknown
//! members are ignored rather than rejected, which is what zod's default strip
//! does.
//!
//! Two members are accepted by the route but not by this parser, because they are
//! gateway work rather than wire shape: `attachments` (ingested into text before
//! routing) and `personalize` (prompt assembly). Both are read by the axum shim
//! before calling this.
//!
//! Content is normalized here rather than in the adapter: a `data:` URL image part
//! becomes an internal [`ContentPart::Image`], and a body that produced no parts
//! at all becomes an empty text body — exactly the route's `parts.length ? parts :
//! ""` fallback.

use serde_json::Value;
use wp_types::{
    ChatRequest, ContentPart, Message, MessageContent, MessageRole, ToolCall, ToolChoice,
    ToolChoiceKeyword, ToolDefinition,
};

use crate::wire::message;

/// Parse a `/v1/chat/completions` body.
///
/// # Errors
///
/// A static message naming the offending member. The route returns it inside the
/// OpenAI envelope with a 400; the zod prose is not reproduced, only the shape and
/// the status.
pub fn parse_request(body: &Value) -> Result<ChatRequest, &'static str> {
    let Some(model) = body.get("model").and_then(Value::as_str) else {
        return Err("model is required.");
    };
    if model.is_empty() {
        return Err("model is required.");
    }

    let messages = parse_messages(body.get("messages"))?;
    if messages.is_empty() {
        return Err("messages must contain at least one entry.");
    }

    let temperature = match body.get("temperature") {
        None | Some(Value::Null) => None,
        Some(v) => {
            let t = v.as_f64().ok_or("temperature must be a number.")?;
            if !(0.0..=2.0).contains(&t) {
                return Err("temperature must be between 0 and 2.");
            }
            Some(t as f32)
        }
    };

    Ok(ChatRequest {
        model: model.to_owned(),
        messages,
        max_tokens: body.get("max_tokens").and_then(crate::wire::json_u32),
        temperature,
        top_p: None,
        stream: body.get("stream").and_then(Value::as_bool),
        stop: None,
        frequency_penalty: None,
        presence_penalty: None,
        seed: None,
        tools: parse_tools(body.get("tools")),
        tool_choice: parse_tool_choice(body.get("tool_choice")),
        mcp: body.get("mcp").and_then(Value::as_bool),
        mcp_servers: string_list(body.get("mcp_servers")),
        web_search: body.get("web_search").and_then(Value::as_bool),
        python: body.get("python").and_then(Value::as_bool),
        reasoning_effort: reasoning_effort(body.get("reasoning_effort"))?,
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

/// `reasoning_effort` is a closed set in the route's schema (`low|medium|high|max`).
fn reasoning_effort(raw: Option<&Value>) -> Result<Option<String>, &'static str> {
    match raw {
        None | Some(Value::Null) => Ok(None),
        Some(v) => match v.as_str() {
            Some(effort @ ("low" | "medium" | "high" | "max")) => Ok(Some(effort.to_owned())),
            _ => Err("reasoning_effort must be low, medium, high or max."),
        },
    }
}

/// The `messages` array.
fn parse_messages(raw: Option<&Value>) -> Result<Vec<Message>, &'static str> {
    let arr = raw.and_then(Value::as_array).ok_or("messages must be an array.")?;
    let mut out = Vec::with_capacity(arr.len());
    for entry in arr {
        let role = match entry.get("role").and_then(Value::as_str) {
            Some("system") => MessageRole::System,
            Some("user") => MessageRole::User,
            Some("assistant") => MessageRole::Assistant,
            Some("tool") => MessageRole::Tool,
            _ => return Err("messages[].role must be system, user, assistant or tool."),
        };
        let mut msg = message(role, parse_content(entry.get("content")));
        msg.tool_call_id = entry
            .get("tool_call_id")
            .and_then(Value::as_str)
            .map(str::to_owned);
        msg.tool_calls = parse_tool_calls(entry.get("tool_calls"))?;
        out.push(msg);
    }
    Ok(out)
}

/// Normalize `content`: string, null, or an array of parts.
///
/// `content: null` is a legal body (an assistant turn that only called tools), and
/// becomes empty text — a `MessageContent` has no null form.
fn parse_content(raw: Option<&Value>) -> MessageContent {
    match raw {
        Some(Value::String(s)) => MessageContent::Text(s.clone()),
        Some(Value::Array(items)) => {
            let mut parts = Vec::new();
            for item in items {
                match item.get("type").and_then(Value::as_str) {
                    Some("text") => {
                        if let Some(text) = item.get("text").and_then(Value::as_str) {
                            parts.push(ContentPart::Text {
                                text: text.to_owned(),
                            });
                        }
                    }
                    Some("image_url") => {
                        let url = item
                            .get("image_url")
                            .and_then(|i| i.get("url"))
                            .and_then(Value::as_str);
                        if let Some((mime, data)) = url.and_then(split_data_url) {
                            parts.push(ContentPart::Image { mime_type: mime, data });
                        }
                    }
                    _ => {}
                }
            }
            if parts.is_empty() {
                MessageContent::Text(String::new())
            } else {
                MessageContent::Parts(parts)
            }
        }
        _ => MessageContent::Text(String::new()),
    }
}

/// `data:<mime>;base64,<payload>` → `(mime, payload)`.
///
/// A remote `https:` image URL has no bytes to forward and is dropped, matching the
/// route: only an inline data URL becomes an internal image part.
fn split_data_url(url: &str) -> Option<(String, String)> {
    let rest = url.strip_prefix("data:")?;
    let (mime, data) = rest.split_once(";base64,")?;
    if mime.is_empty() || mime.contains(';') || data.is_empty() {
        return None;
    }
    Some((mime.to_owned(), data.to_owned()))
}

/// Assistant `tool_calls` as replayed by a client.
///
/// Arguments stay a **string**: it is the model's own JSON text, and parsing it
/// here would lose the fragments a replay is entitled to send verbatim.
fn parse_tool_calls(raw: Option<&Value>) -> Result<Option<Vec<ToolCall>>, &'static str> {
    let Some(arr) = raw.and_then(Value::as_array) else {
        return Ok(None);
    };
    let mut calls = Vec::with_capacity(arr.len());
    for call in arr {
        let id = call
            .get("id")
            .and_then(Value::as_str)
            .ok_or("tool_calls[].id is required.")?;
        let function = call.get("function").ok_or("tool_calls[].function is required.")?;
        let name = function
            .get("name")
            .and_then(Value::as_str)
            .ok_or("tool_calls[].function.name is required.")?;
        let arguments = function
            .get("arguments")
            .and_then(Value::as_str)
            .unwrap_or("{}");
        calls.push(ToolCall {
            id: id.to_owned(),
            name: name.to_owned(),
            arguments: arguments.to_owned(),
        });
    }
    Ok(if calls.is_empty() { None } else { Some(calls) })
}

/// Tools are `{type:"function", function:{name, description?, parameters?}}`.
fn parse_tools(raw: Option<&Value>) -> Option<Vec<ToolDefinition>> {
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

/// `"auto"|"none"|"required"` or `{type,function:{name}}`.
fn parse_tool_choice(raw: Option<&Value>) -> Option<ToolChoice> {
    match raw? {
        Value::String(word) => match word.as_str() {
            "auto" => Some(ToolChoice::Keyword(ToolChoiceKeyword::Auto)),
            "none" => Some(ToolChoice::Keyword(ToolChoiceKeyword::None)),
            "required" => Some(ToolChoice::Keyword(ToolChoiceKeyword::Required)),
            _ => None,
        },
        Value::Object(_) => {
            let name = raw?.get("function")?.get("name")?.as_str()?;
            Some(ToolChoice::Named {
                name: name.to_owned(),
            })
        }
        _ => None,
    }
}
