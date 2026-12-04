//! Request replay: store enough of a request to run it again.
//!
//! Ported from `services/request-replay.ts`. The request log could say a call cost $0.0004 with
//! 39 input tokens and could not say what was asked, so "re-run that against a different model"
//! was impossible: the messages lived only in the client's process.
//!
//! ## What is stored, and what is deliberately not
//!
//! The projection keeps everything that affects the answer — messages, sampling, tools, tool
//! choice — and drops everything that describes **this transport**:
//!
//! - `signal`: replaying a cancellation would abort the replay.
//! - `mcp` / `mcp_servers` / `python`: replaying them re-runs tool side effects.
//! - `web_search`: same, and the results would differ anyway.
//! - the caller's id: a replay runs with the **replayer's** authority, destination re-resolved
//!   through current routing, so carrying the original identity would be both wrong and a
//!   privilege question.
//!
//! This is why [`ChatRequest`] carries wire fields only and the transport lives in
//! `wp_types::Caller`: the split was made in the type system precisely so this module could
//! persist one without the other.
//!
//! ## Non-text parts become a NAMED placeholder
//!
//! An image dominates the size, and a replay cannot faithfully reproduce it, so storing it would
//! be storage without use — and a replay that quietly omitted it would look like the model
//! ignored the attachment. `stripped_parts` records how many went, so the dashboard can say so.
//!
//! ## Bounded, and honest when it is not
//!
//! The body is capped at 64 KB. Above that the messages are dropped and the body is flagged
//! **truncated**, which answers `409 NOT_REPLAYABLE`: storing a half-cut JSON string would
//! produce a body that parses to something the caller never sent — a replay that is subtly not
//! the request.
//!
//! ## `no_log` keys store nothing, and FAILED requests store a body too
//!
//! The second half is the one that had to be fixed: a body written only on success means exactly
//! the rows someone wants to retry are the ones that cannot be.

use serde_json::{json, Value};
use wp_types::{ChatRequest, ContentPart, Message, MessageContent};

pub mod stash;

pub use stash::{ReplayStore, StoreOutcome as ReplayStoreOutcome};

/// Cap on the stored body. Above it the body is kept truncated and NOT replayable.
pub const REPLAY_BODY_MAX_BYTES: usize = 64 * 1024;

/// A storable, replayable projection of a request.
#[derive(Debug, Clone, PartialEq)]
pub struct ReplayBody {
    /// The projection itself.
    pub body: Value,
    /// Its size in bytes, as serialized.
    pub bytes: usize,
    /// True when the messages were dropped because the body was too large.
    pub truncated: bool,
    /// How many non-text parts were replaced by a placeholder.
    pub stripped_parts: usize,
}

/// The storable/replayable projection of a request.
///
/// `None` when there is nothing worth replaying: an empty message list cannot be resubmitted, so
/// storing it would only offer a button that cannot work.
pub fn replayable_body(request: &ChatRequest) -> Option<ReplayBody> {
    if request.messages.is_empty() {
        return None;
    }
    let mut stripped_parts = 0usize;
    let messages: Vec<Message> = request
        .messages
        .iter()
        .map(|message| strip_message(message, &mut stripped_parts))
        .collect();
    let projection = projection_of(request, &messages);
    let serialised = serde_json::to_string(&projection).ok()?;
    let bytes = serialised.len();
    if bytes <= REPLAY_BODY_MAX_BYTES {
        return Some(ReplayBody {
            body: projection,
            bytes,
            truncated: false,
            stripped_parts,
        });
    }
    // Too large: keep everything except the messages, which is the part that made it large.
    let trimmed = projection_of(request, &[]);
    Some(ReplayBody {
        body: trimmed,
        bytes,
        truncated: true,
        stripped_parts,
    })
}

/// Replace every non-text part with a named placeholder, counting it.
fn strip_message(message: &Message, stripped_parts: &mut usize) -> Message {
    let MessageContent::Parts(parts) = &message.content else {
        return message.clone();
    };
    let replaced: Vec<ContentPart> = parts
        .iter()
        .map(|part| match part {
            ContentPart::Text { .. } => part.clone(),
            ContentPart::Image { .. } => {
                *stripped_parts += 1;
                ContentPart::Text {
                    // Named, not dropped: a replay that quietly omitted an image would look
                    // like the model ignored it.
                    text: "[image omitted from the replay]".to_owned(),
                }
            }
        })
        .collect();
    Message {
        content: MessageContent::Parts(replaced),
        ..message.clone()
    }
}

/// The projection: the request minus everything transport-shaped.
fn projection_of(request: &ChatRequest, messages: &[Message]) -> Value {
    let mut body = json!({
        "model": request.model,
        "messages": messages,
    });
    let object = body.as_object_mut().expect("an object literal");
    let mut put = |key: &str, value: Value| {
        if !value.is_null() {
            object.insert(key.to_owned(), value);
        }
    };
    put("maxTokens", json!(request.max_tokens));
    put("temperature", json!(request.temperature));
    put("topP", json!(request.top_p));
    put("stop", json!(request.stop));
    put("frequencyPenalty", json!(request.frequency_penalty));
    put("presencePenalty", json!(request.presence_penalty));
    put("seed", json!(request.seed));
    put("toolChoice", json!(request.tool_choice));
    if let Some(tools) = request.tools.as_ref().filter(|tools| !tools.is_empty()) {
        put("tools", json!(tools));
    }
    body
}

/// Why a stored body cannot be replayed, in the caller's words.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ReplayRefusal {
    /// Nothing was stored: no body, a cache hit, or a `no_log` key.
    NothingStored,
    /// The body was too large to keep in full.
    Truncated,
    /// The stored body has no messages.
    NoMessages,
}

impl ReplayRefusal {
    /// The sentence the dashboard shows.
    pub fn reason(self, bytes: Option<usize>) -> String {
        match self {
            Self::NothingStored => "No body was stored for this request, so it cannot be replayed. \
                 Requests made before this feature existed, cache hits, and calls through a key \
                 with logging off have no body."
                .to_owned(),
            Self::Truncated => format!(
                "This request was too large to store in full ({}KB). Replaying the part that was \
                 kept would not be the request you sent.",
                bytes.unwrap_or(0) / 1024
            ),
            Self::NoMessages => "The stored body has no messages to replay.".to_owned(),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use wp_types::{MessageRole, ToolDefinition};

    fn text_message(role: MessageRole, text: &str) -> Message {
        Message {
            role,
            content: MessageContent::Text(text.into()),
            name: None,
            tool_call_id: None,
            tool_calls: None,
        }
    }

    fn request() -> ChatRequest {
        ChatRequest {
            model: "gpt-4o".into(),
            messages: vec![text_message(MessageRole::User, "what is 2+2")],
            temperature: Some(0.0),
            max_tokens: Some(64),
            ..ChatRequest::default()
        }
    }

    /// **The invariant.** Transport state is never stored: `signal`, `mcp`, `web_search` and the
    /// caller's id have no place in a replayed body.
    #[test]
    fn transport_state_is_never_stored() {
        let mut request = request();
        request.mcp = Some(true);
        request.mcp_servers = Some(vec!["files".into()]);
        request.web_search = Some(true);
        request.python = Some(true);
        request.stream = Some(true);
        let body = replayable_body(&request).expect("a body");
        let stored = body.body.to_string();
        for absent in ["mcp", "webSearch", "python", "stream", "signal", "userId"] {
            assert!(!stored.contains(absent), "{absent} must not be stored: {stored}");
        }
        // Sampling IS stored: it changes the answer.
        assert_eq!(body.body["temperature"], json!(0.0));
        assert_eq!(body.body["maxTokens"], json!(64));
        assert_eq!(body.body["messages"][0]["content"], json!("what is 2+2"));
        assert!(!body.truncated);
    }

    /// **The invariant.** A body over the cap is stored without its messages and flagged, never
    /// as a half-cut JSON string.
    #[test]
    fn an_oversized_body_is_truncated_and_flagged() {
        let mut request = request();
        request.messages = vec![text_message(MessageRole::User, &"x".repeat(REPLAY_BODY_MAX_BYTES))];
        let body = replayable_body(&request).expect("a body");
        assert!(body.truncated);
        assert!(body.bytes > REPLAY_BODY_MAX_BYTES);
        assert_eq!(body.body["messages"], json!([]), "messages are what made it large");
        assert_eq!(body.body["model"], json!("gpt-4o"), "the rest is still there");
        assert!(ReplayRefusal::Truncated.reason(Some(body.bytes)).contains("64"));
    }

    /// **The invariant.** A non-text part becomes a named placeholder and is counted, and tools
    /// are stored only when they are part of the request.
    #[test]
    fn a_non_text_part_becomes_a_named_placeholder_and_is_counted() {
        let mut request = request();
        request.messages.insert(
            0,
            Message {
                role: MessageRole::User,
                content: MessageContent::Parts(vec![
                    ContentPart::Text { text: "look".into() },
                    ContentPart::Image { mime_type: "image/png".into(), data: "AAA".into() },
                ]),
                name: None,
                tool_call_id: None,
                tool_calls: None,
            },
        );
        request.tools = Some(vec![ToolDefinition {
            name: "read".into(),
            description: None,
            parameters: None,
        }]);
        let body = replayable_body(&request).expect("a body");
        assert_eq!(body.stripped_parts, 1);
        let stored = body.body.to_string();
        assert!(stored.contains("[image omitted from the replay]"), "{stored}");
        assert!(!stored.contains("AAA"), "the bytes are not stored");
        assert_eq!(body.body["tools"][0]["name"], json!("read"));

        // An empty message list has nothing to replay.
        assert!(replayable_body(&ChatRequest::default()).is_none());
        assert!(ReplayRefusal::NothingStored.reason(None).contains("No body was stored"));
    }
}
