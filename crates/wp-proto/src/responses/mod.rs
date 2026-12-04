//! OpenAI Responses — the protocol Codex speaks.
//!
//! Named SSE events in one order (`response.created` → deltas →
//! `response.completed`), with `response.created` first even for an empty turn: a
//! client that receives no creation event treats the stream as a failed response.
//!
//! Two protocol-specific facts live here rather than in a route:
//!
//! - **`tool_choice: "required"` is downgraded to `"auto"`** on the buffered path.
//!   It is a Responses-API concept that OpenAI-compatible chat endpoints reject
//!   outright with a 400, which surfaces as "all providers exhausted" for a
//!   request that merely insisted on tools.
//! - **The streaming path forwards only `tool_choice: "none"`.** Ported as it
//!   stands: the source sends no other value while streaming.

pub mod event;
pub mod request;

pub use event::{render_response, Renderer};
pub use request::parse_request;

use wp_types::{ToolChoice, ToolChoiceKeyword};

/// The tool choice a **streaming** Responses request forwards.
///
/// Only `"none"` survives, matching the route: every other value is dropped rather
/// than forwarded, so a client that asks for `required` mid-stream gets the
/// provider's default instead of a 400.
pub fn streaming_tool_choice(choice: Option<ToolChoice>) -> Option<ToolChoice> {
    match choice {
        Some(ToolChoice::Keyword(ToolChoiceKeyword::None)) => choice,
        _ => None,
    }
}

/// The tool choice a **buffered** Responses request forwards.
///
/// `required` becomes `auto`: insisting on a tool call must not fail the request
/// upstream. `auto` and `none` pass through; a named function is dropped, because
/// the Responses API has no equivalent shape here.
pub fn buffered_tool_choice(choice: Option<ToolChoice>) -> Option<ToolChoice> {
    match choice {
        Some(ToolChoice::Keyword(ToolChoiceKeyword::Required)) => {
            Some(ToolChoice::Keyword(ToolChoiceKeyword::Auto))
        }
        Some(ToolChoice::Keyword(ToolChoiceKeyword::Auto))
        | Some(ToolChoice::Keyword(ToolChoiceKeyword::None)) => choice,
        _ => None,
    }
}
