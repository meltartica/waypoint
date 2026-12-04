//! The normalized chat request and response.
//!
//! One shape behind five protocol surfaces. It carries **wire fields only**:
//! transport state (the caller, cancellation) lives in [`crate::Caller`], so the
//! replay path can persist a request body without persisting a socket.

use crate::message::{Message, ToolChoice, ToolCall, ToolDefinition};
use crate::provider::ProviderName;
use crate::usage::TokenUsage;
use serde::{Deserialize, Serialize};

/// Why generation stopped.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum FinishReason {
    /// Natural end.
    Stop,
    /// Hit `max_tokens`.
    Length,
    /// Upstream error surfaced mid-stream.
    Error,
    /// A safety filter intervened.
    ContentFilter,
    /// The model asked to call tools; the agent loop continues.
    ToolCalls,
}

/// A provider-agnostic generation request.
///
/// Every optional field is `skip_serializing_if` because providers reject fields
/// they do not understand, and a `null` is not the same as absent for several of
/// them.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChatRequest {
    /// Model id after alias resolution. Aliases are resolved **before** this
    /// point so capability narrowing, pricing and the request row all see the
    /// real id.
    pub model: String,
    /// The conversation.
    pub messages: Vec<Message>,
    /// Output cap.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max_tokens: Option<u32>,
    /// Sampling temperature.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub temperature: Option<f32>,
    /// Nucleus sampling.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub top_p: Option<f32>,
    /// Whether the caller wants a stream.
    ///
    /// Load-bearing: the route must branch on this **before** touching a
    /// provider. Awaiting a buffered `chat()` and then discarding it on the
    /// streaming path ran a silent full generation first, billed upstream twice
    /// and wrote two request rows.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub stream: Option<bool>,
    /// Stop sequences.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub stop: Option<Vec<String>>,
    /// Frequency penalty.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub frequency_penalty: Option<f32>,
    /// Presence penalty.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub presence_penalty: Option<f32>,
    /// Determinism seed.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub seed: Option<i64>,
    /// Tools the model may call.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tools: Option<Vec<ToolDefinition>>,
    /// How tools may be chosen.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tool_choice: Option<ToolChoice>,
    /// Opt into the MCP agent loop. Absent means the old behaviour exactly: a
    /// model may return a tool call, but nothing executes it here.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub mcp: Option<bool>,
    /// Narrow the MCP surface to these slugs. Implies `mcp: true`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub mcp_servers: Option<Vec<String>>,
    /// Advertise the gateway's `web_search` tool. Independent of `mcp`: search
    /// needs no registered server and no `mcp.invoke`, so gating it behind an
    /// unrelated switch would be wrong.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub web_search: Option<bool>,
    /// Advertise the gateway's `python` tool. Independent of `mcp` for the same
    /// reason: the sandbox container is the boundary, not a role check.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub python: Option<bool>,
    /// Thinking effort for models that expose levels.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reasoning_effort: Option<String>,
}

/// A completed, non-streamed generation.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChatResponse {
    /// Provider response id, echoed to the caller.
    pub id: String,
    /// Which provider actually served it.
    pub provider: ProviderName,
    /// The model that actually ran (may differ from the alias).
    pub model: String,
    /// The answer text.
    pub content: String,
    /// Why it stopped.
    pub finish_reason: FinishReason,
    /// Token accounting.
    pub usage: TokenUsage,
    /// Wall time for the upstream call.
    pub latency_ms: u64,
    /// Present when the model asked to call tools.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tool_calls: Option<Vec<ToolCall>>,
}
