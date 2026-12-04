//! Messages, content parts and tools.
//!
//! A message body is either plain text or a list of parts, because multimodal
//! turns need images. `MessageContent::Text` stays the common case: a plain
//! string is still a valid body, so no adapter has to handle the array form
//! unless the model actually accepts images.

use serde::{Deserialize, Serialize};

/// Who produced a message.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum MessageRole {
    /// Guardrails and instructions.
    System,
    /// The person.
    User,
    /// The model.
    Assistant,
    /// The result of a tool call.
    Tool,
}

/// One piece of a multimodal body.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "lowercase")]
pub enum ContentPart {
    /// Text.
    Text {
        /// The words.
        text: String,
    },
    /// An inline image, base64 in `data`.
    Image {
        /// MIME type, e.g. `image/png`.
        #[serde(rename = "mimeType")]
        mime_type: String,
        /// Base64 payload, no data-URI prefix.
        data: String,
    },
}

/// A message body: plain text, or an ordered list of parts.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum MessageContent {
    /// The common case.
    Text(String),
    /// A multimodal turn.
    Parts(Vec<ContentPart>),
}

impl From<String> for MessageContent {
    fn from(s: String) -> Self {
        MessageContent::Text(s)
    }
}

impl From<&str> for MessageContent {
    fn from(s: &str) -> Self {
        MessageContent::Text(s.to_owned())
    }
}

/// A tool the model may call. `parameters` is a JSON Schema object.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ToolDefinition {
    /// Function name the model emits.
    pub name: String,
    /// What it does. The model reads this to decide whether to call it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    /// JSON Schema for the arguments.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub parameters: Option<serde_json::Value>,
}

/// The three keyword forms of tool choice.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ToolChoiceKeyword {
    /// The model decides.
    Auto,
    /// No tools this turn.
    None,
    /// At least one call is required.
    Required,
}

/// How the model may choose tools.
///
/// Each protocol renders this differently: OpenAI takes
/// `"auto"|"none"|"required"|{type:"function",...}`, Anthropic takes a
/// `{type:...}` object, Gemini takes a `functionCallingConfig` mode. The
/// normalization lives here so four adapters cannot disagree.
///
/// Untagged with the keyword form first, because a bare `"auto"` is a string and
/// an object can never match it — the order is what makes this unambiguous.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum ToolChoice {
    /// `"auto"`, `"none"` or `"required"`.
    Keyword(ToolChoiceKeyword),
    /// Force one named function.
    Named {
        /// The function to force.
        name: String,
    },
}

/// A tool call requested by the model.
///
/// `arguments` is the model's JSON **string**, not parsed. Models emit invalid
/// JSON often enough that parsing is the caller's decision; Anthropic sends a
/// structured object and its adapter serializes it to keep this uniform.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ToolCall {
    /// Provider-assigned id, matched to a `tool` message next turn.
    pub id: String,
    /// Function name.
    pub name: String,
    /// Raw JSON text.
    pub arguments: String,
}

/// One turn of the conversation.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Message {
    /// Who said it.
    pub role: MessageRole,
    /// What they said.
    pub content: MessageContent,
    /// Optional participant name, for multi-agent prompts.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    /// Set on `role: Tool`: which call this result answers.
    #[serde(rename = "toolCallId", default, skip_serializing_if = "Option::is_none")]
    pub tool_call_id: Option<String>,
    /// Set on assistant messages that requested tool calls.
    #[serde(rename = "toolCalls", default, skip_serializing_if = "Option::is_none")]
    pub tool_calls: Option<Vec<ToolCall>>,
}

/// True when a body carries at least one image part.
///
/// The gateway uses this to refuse a multimodal turn before sending it to a
/// text-only model, which would reject the whole request rather than ignore the
/// part it cannot read.
pub fn has_image_part(content: &MessageContent) -> bool {
    match content {
        MessageContent::Text(_) => false,
        MessageContent::Parts(parts) => parts
            .iter()
            .any(|p| matches!(p, ContentPart::Image { .. })),
    }
}

/// Flatten a body to plain text.
///
/// Used wherever only the words matter: token counting, request logging,
/// tool-result plumbing, and adapters with no image support. Joining with a
/// newline keeps separate text parts as separate lines instead of running them
/// together into one sentence the model never wrote.
pub fn content_to_text(content: &MessageContent) -> String {
    match content {
        MessageContent::Text(t) => t.clone(),
        MessageContent::Parts(parts) => parts
            .iter()
            .filter_map(|p| match p {
                ContentPart::Text { text } => Some(text.as_str()),
                ContentPart::Image { .. } => None,
            })
            .collect::<Vec<_>>()
            .join("\n"),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_plain_string_is_a_valid_body() {
        let m: Message =
            serde_json::from_str(r#"{"role":"user","content":"hello"}"#).unwrap();
        assert_eq!(m.content, MessageContent::Text("hello".into()));
        assert!(!has_image_part(&m.content));
    }

    #[test]
    fn parts_round_trip_with_camel_case_mime_type() {
        let m: Message = serde_json::from_str(
            r#"{"role":"user","content":[{"type":"text","text":"what is this"},
                                        {"type":"image","mimeType":"image/png","data":"AAA"}]}"#,
        )
        .unwrap();
        assert!(has_image_part(&m.content));
        assert_eq!(content_to_text(&m.content), "what is this");
    }

    #[test]
    fn tool_choice_keyword_and_named_are_distinguishable() {
        let kw: ToolChoice = serde_json::from_str(r#""required""#).unwrap();
        assert_eq!(kw, ToolChoice::Keyword(ToolChoiceKeyword::Required));
        let named: ToolChoice = serde_json::from_str(r#"{"name":"search"}"#).unwrap();
        assert_eq!(named, ToolChoice::Named { name: "search".into() });
    }
}
