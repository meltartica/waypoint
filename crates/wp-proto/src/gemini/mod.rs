//! Native Gemini — `generateContent` / `streamGenerateContent`.
//!
//! Shape: `{contents:[{role:"user"|"model",parts:[{text}]}], systemInstruction?,
//! generationConfig?}`. Gemini calls the assistant role **`model`**, and it has no
//! distinct finish reason for a tool call: the candidate still reports `STOP`.
//!
//! The `:method` suffix is the routing hazard. Hono will not expose a param
//! spanning an escaped `:method` suffix and dispatches to the **first** matching
//! pattern, so one wildcard handler captures the segment, splits on `:` and
//! branches. [`path`] owns that split; two registrations on the same path would
//! shadow each other.

pub mod event;
pub mod path;

pub use event::{render_response, Renderer};
pub use path::{model_of, parse_path, split_method, Method, ModelPath};

use wp_types::FinishReason;

/// Gemini's `finishReason` for a finish reason.
///
/// `ToolCalls` maps to `STOP` on purpose: this protocol has no `tool_use` stop
/// reason, and inventing one makes a strict client reject the candidate.
pub fn finish_reason(reason: FinishReason) -> &'static str {
    match reason {
        FinishReason::Length => "MAX_TOKENS",
        FinishReason::ContentFilter => "SAFETY",
        _ => "STOP",
    }
}
