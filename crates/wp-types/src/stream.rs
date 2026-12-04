//! Normalized stream events.
//!
//! Providers report streaming very differently. Adapters normalize onto these
//! six kinds and each protocol route re-renders them into its own wire format:
//! SSE for OpenAI/Anthropic/Gemini, NDJSON for Ollama.
//!
//! Two invariants live in this type and are easy to break when adding a variant:
//!
//! - **Reasoning is not text.** It must not be appended to the assistant's
//!   content, or a model's scratchpad leaks into the user-visible reply. Every
//!   surface has to decide where it goes.
//! - **`done` is emitted exactly once.** Adapters emit their own; the router
//!   swallows it. Two `done` events close the caller's stream twice and the
//!   second close is silent.

use crate::chat::FinishReason;
use crate::usage::TokenUsage;
use serde::{Deserialize, Serialize};

/// One normalized event in a stream.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum StreamEvent {
    /// Answer text.
    Text {
        /// The delta, not the accumulated text.
        delta: String,
    },
    /// Reasoning ("thinking") text.
    Reasoning {
        /// The delta.
        delta: String,
    },
    /// A tool call the **client** is expected to run.
    ///
    /// `arguments_delta` is a **partial JSON fragment**: providers split tool
    /// arguments across chunks, so consumers concatenate by `index` and parse
    /// only once the stream finishes. Gemini is the exception and sends the
    /// whole `functionCall` at once.
    #[serde(rename_all = "camelCase")]
    ToolCall {
        /// Groups fragments of the same call.
        index: u32,
        /// Present on the first fragment.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        id: Option<String>,
        /// Present on the first fragment.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        name: Option<String>,
        /// Partial JSON.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        arguments_delta: Option<String>,
    },
    /// The result of a tool the **gateway** executed (MCP, search, python).
    ///
    /// Distinct from [`StreamEvent::ToolCall`]: that asks the client to act,
    /// this reports something that already happened. Never re-emit a
    /// `tool_call` for a gateway-executed tool — the adapter already streamed
    /// it, and the duplicate row spins forever.
    ToolResult {
        /// The call this answers.
        id: String,
        /// Tool name.
        name: String,
        /// Whether it succeeded.
        ok: bool,
        /// Rendered output, already truncated by the feature.
        content: String,
    },
    /// Token accounting, usually the last frame before `done`.
    Usage {
        /// The counts.
        usage: TokenUsage,
    },
    /// Terminal event. Exactly one per stream.
    #[serde(rename_all = "camelCase")]
    Done {
        /// Why generation stopped.
        finish_reason: FinishReason,
        /// The model that ran.
        model: String,
        /// The response id.
        id: String,
        /// Usage, when the provider only reports it here.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        usage: Option<TokenUsage>,
    },
}

/// A batch of events sharing one response id.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct StreamChunk {
    /// Response id.
    pub id: String,
    /// Events in order.
    pub events: Vec<StreamEvent>,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn variants_use_the_wire_names_the_routes_match_on() {
        assert_eq!(
            serde_json::to_string(&StreamEvent::Text { delta: "hi".into() }).unwrap(),
            r#"{"type":"text","delta":"hi"}"#
        );
        assert_eq!(
            serde_json::to_string(&StreamEvent::Reasoning { delta: "hm".into() }).unwrap(),
            r#"{"type":"reasoning","delta":"hm"}"#
        );
        let call = StreamEvent::ToolCall {
            index: 0,
            id: Some("c1".into()),
            name: Some("search".into()),
            arguments_delta: Some("{\"q\":".into()),
        };
        assert!(serde_json::to_string(&call).unwrap().contains("\"argumentsDelta\""));
    }

    #[test]
    fn partial_arguments_are_not_parsed_here() {
        // The fragment is deliberately invalid JSON; it must survive as text.
        let call = StreamEvent::ToolCall {
            index: 1,
            id: None,
            name: None,
            arguments_delta: Some("{\"q\":".into()),
        };
        let json = serde_json::to_string(&call).unwrap();
        let back: StreamEvent = serde_json::from_str(&json).unwrap();
        assert_eq!(back, call);
    }
}
