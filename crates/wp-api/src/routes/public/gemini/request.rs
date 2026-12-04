//! The Gemini native body → [`ChatRequest`] mapping.
//!
//! Ported from `toMessages` and the schema half of `parseRequest` in
//! `apps/api/src/routes/gemini.ts`. Split from the route because it is pure: no router, no
//! state, and a test can call it directly.
//!
//! ## Three shape facts a generic adapter would get wrong
//!
//! - **Gemini calls the assistant `model`.** A body with `role: "model"` is an assistant turn,
//!   and anything else is a user turn — there is no `system` role in `contents`, which is why
//!   `systemInstruction` is a separate field.
//! - **A `functionResponse` part is a tool RESULT, not user text.** Reading it as text makes
//!   the model see its own tool output as something the user said.
//! - **A `functionCall` part is a complete call.** Gemini does not stream argument fragments,
//!   so the arguments travel as serialised JSON in one piece.
//!
//! ## What is deliberately not read
//!
//! `safetySettings`, `cachedContent`, `responseSchema` and the rest of `generationConfig` are
//! dropped: no adapter in this workspace can honour them, and forwarding a field a provider
//! silently ignores is how a control becomes decorative.

use serde_json::Value;
use wp_proto::gemini::Method;
use wp_proto::wire::{json_f32, json_u32};
use wp_types::{
    ChatRequest, Message, MessageContent, MessageRole, ToolCall, ToolDefinition,
};

/// The normalized request for one `/v1beta/models/{model}:{method}` call.
pub fn parse(model: &str, method: Method, body: &Value) -> Result<ChatRequest, &'static str> {
    let messages = messages(body);
    if messages.is_empty() {
        return Err("contents must contain at least one entry.");
    }
    let config = body.get("generationConfig");
    Ok(ChatRequest {
        model: model.to_owned(),
        messages,
        max_tokens: config.and_then(|c| c.get("maxOutputTokens")).and_then(json_u32),
        temperature: config.and_then(|c| c.get("temperature")).and_then(json_f32),
        top_p: config.and_then(|c| c.get("topP")).and_then(json_f32),
        // The method decides this, not the body: `:streamGenerateContent` is the request.
        stream: Some(method == Method::StreamGenerateContent),
        stop: config
            .and_then(|c| c.get("stopSequences"))
            .and_then(Value::as_array)
            .map(|values| values.iter().filter_map(Value::as_str).map(str::to_owned).collect()),
        frequency_penalty: None,
        presence_penalty: None,
        seed: None,
        tools: tools(body),
        tool_choice: None,
        // Gateway extensions, at the top level because Gemini's own schema has no such field
        // and putting them inside `generationConfig` would look like a native option.
        mcp: body.get("mcp").and_then(Value::as_bool),
        mcp_servers: body
            .get("mcp_servers")
            .and_then(Value::as_array)
            .map(|servers| servers.iter().filter_map(Value::as_str).map(str::to_owned).collect()),
        web_search: body.get("web_search").and_then(Value::as_bool),
        python: body.get("python").and_then(Value::as_bool),
        reasoning_effort: None,
    })
}

/// `systemInstruction` first, then every `contents` entry in order.
fn messages(body: &Value) -> Vec<Message> {
    let mut messages = Vec::new();
    if let Some(text) = body
        .get("systemInstruction")
        .and_then(|instruction| instruction.get("parts"))
        .and_then(Value::as_array)
        .and_then(|parts| part_texts(parts))
    {
        messages.push(text_message(MessageRole::System, text));
    }
    let Some(contents) = body.get("contents").and_then(Value::as_array) else {
        return messages;
    };
    for entry in contents {
        let parts = entry
            .get("parts")
            .and_then(Value::as_array)
            .map(Vec::as_slice)
            .unwrap_or_default();
        let role = if entry.get("role").and_then(Value::as_str) == Some("model") {
            MessageRole::Assistant
        } else {
            MessageRole::User
        };
        let calls = calls_of(parts, messages.len());
        // A tool RESULT, before anything else: reading it as text shows the model its own
        // output as something the user said.
        let responses = responses_of(parts);
        if !responses.is_empty() {
            messages.extend(responses.into_iter().map(tool_message));
            continue;
        }
        let text = part_texts(parts).unwrap_or_default();
        if calls.is_empty() {
            if !text.is_empty() {
                messages.push(text_message(role, text));
            }
        } else {
            messages.push(Message {
                role,
                content: MessageContent::Text(text),
                name: None,
                tool_call_id: None,
                tool_calls: Some(calls),
            });
        }
    }
    messages
}

/// The `functionCall` parts of one entry, as tool calls.
///
/// The id is invented because Gemini's `functionCall` has none, and it is numbered by
/// position rather than by name: a turn that calls the same tool twice would otherwise
/// produce two results the next round cannot tell apart.
fn calls_of(parts: &[Value], index: usize) -> Vec<ToolCall> {
    parts
        .iter()
        .filter_map(|part| part.get("functionCall"))
        .map(|call| ToolCall {
            id: format!(
                "{}_{}",
                call.get("name").and_then(Value::as_str).unwrap_or("call"),
                index
            ),
            name: call
                .get("name")
                .and_then(Value::as_str)
                .unwrap_or_default()
                .to_owned(),
            arguments: call
                .get("args")
                .map(Value::to_string)
                .unwrap_or_else(|| "{}".to_owned()),
        })
        .collect()
}

/// The `functionResponse` parts of one entry.
fn responses_of(parts: &[Value]) -> Vec<&Value> {
    parts
        .iter()
        .filter_map(|part| part.get("functionResponse"))
        .collect()
}

/// One `functionResponse` as a tool message.
fn tool_message(response: &Value) -> Message {
    let name = response
        .get("name")
        .and_then(Value::as_str)
        .unwrap_or_default();
    let output = match response.get("response") {
        Some(Value::String(text)) => text.clone(),
        Some(value) => value.to_string(),
        None => "{}".to_owned(),
    };
    Message {
        role: MessageRole::Tool,
        content: MessageContent::Text(output),
        name: None,
        tool_call_id: Some(name.to_owned()),
        tool_calls: None,
    }
}

/// The text of every `text` part, joined with newlines; `None` when there is none.
fn part_texts(parts: &[Value]) -> Option<String> {
    let texts: Vec<&str> = parts
        .iter()
        .filter_map(|part| part.get("text").and_then(Value::as_str))
        .filter(|text| !text.is_empty())
        .collect();
    if texts.is_empty() {
        None
    } else {
        Some(texts.join("\n"))
    }
}

/// One text message.
fn text_message(role: MessageRole, text: String) -> Message {
    Message {
        role,
        content: MessageContent::Text(text),
        name: None,
        tool_call_id: None,
        tool_calls: None,
    }
}

/// `tools[].functionDeclarations[]` flattened, which is the shape Gemini actually sends.
fn tools(body: &Value) -> Option<Vec<ToolDefinition>> {
    let declarations: Vec<ToolDefinition> = body
        .get("tools")
        .and_then(Value::as_array)?
        .iter()
        .filter_map(|tool| tool.get("functionDeclarations").and_then(Value::as_array))
        .flatten()
        .filter_map(|declaration| {
            let name = declaration.get("name").and_then(Value::as_str)?;
            Some(ToolDefinition {
                name: name.to_owned(),
                description: declaration
                    .get("description")
                    .and_then(Value::as_str)
                    .map(str::to_owned),
                parameters: declaration.get("parameters").cloned(),
            })
        })
        .collect();
    if declarations.is_empty() {
        None
    } else {
        Some(declarations)
    }
}


#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    /// Gemini's role vocabulary: `model` is the assistant, and `systemInstruction` is not a
    /// role at all.
    #[test]
    fn the_model_role_is_the_assistant_and_the_system_instruction_comes_first() {
        let body = json!({
            "systemInstruction": { "parts": [{ "text": "be brief" }] },
            "contents": [
                { "role": "user", "parts": [{ "text": "hi" }] },
                { "role": "model", "parts": [{ "text": "hello" }] },
            ],
        });
        let chat = parse("gemini-2.5-pro", Method::GenerateContent, &body).expect("valid");
        assert_eq!(chat.messages.len(), 3);
        assert_eq!(chat.messages[0].role, MessageRole::System);
        assert_eq!(chat.messages[1].role, MessageRole::User);
        assert_eq!(chat.messages[2].role, MessageRole::Assistant);
        assert_eq!(chat.stream, Some(false), "the method decides streaming");
    }

    /// A `functionResponse` part is a tool result, and a `functionCall` part is a complete
    /// call — neither is user text.
    #[test]
    fn function_parts_are_read_as_tool_results_and_calls() {
        let body = json!({
            "contents": [
                { "role": "user", "parts": [{ "functionResponse": { "name": "search", "response": { "ok": true } } }] },
                { "role": "model", "parts": [{ "functionCall": { "name": "search", "args": { "q": "x" } } }] },
            ],
        });
        let chat = parse("gemini-2.5-pro", Method::StreamGenerateContent, &body).expect("valid");
        assert_eq!(chat.messages[0].role, MessageRole::Tool);
        assert_eq!(chat.messages[0].tool_call_id.as_deref(), Some("search"));
        assert_eq!(chat.messages[1].tool_calls.as_ref().map(Vec::len), Some(1));
        assert_eq!(chat.stream, Some(true));
    }

    /// An empty body is a 400 in Gemini's envelope rather than an empty turn.
    #[test]
    fn contents_are_required() {
        assert_eq!(
            parse("gemini-2.5-pro", Method::GenerateContent, &json!({ "contents": [] })),
            Err("contents must contain at least one entry.")
        );
    }
}
