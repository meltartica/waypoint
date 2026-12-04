//! Anthropic Messages — the protocol Claude Code speaks.
//!
//! Named SSE events in a fixed order (`message_start` → `content_block_*` →
//! `message_delta` → `message_stop`), and a buffered body built to the **complete**
//! `Message` shape: nullable declared fields are emitted as explicit `null`, not
//! omitted, because a strict SDK client distinguishes "absent" from "null".
//!
//! The event order is not cosmetic. `thinking` and `text` cannot share a content
//! block, so a reasoning phase that is not closed before the first text delta
//! produces a stream Claude Code renders as an error; and a tool-use block closed
//! after `message_delta` is dropped by the client entirely.

pub mod event;
pub mod request;

pub use event::{render_message, Renderer};
pub use request::parse_request;

use wp_types::FinishReason;

/// Anthropic's `stop_reason` for a finish reason.
///
/// `tool_use` is **not** here: it is decided by whether the turn produced a tool
/// call, not by the finish reason, because adapters report `tool_calls` while the
/// model may also have hit its token cap.
pub fn stop_reason(reason: FinishReason) -> &'static str {
    match reason {
        FinishReason::Length => "max_tokens",
        FinishReason::ContentFilter => "refusal",
        _ => "end_turn",
    }
}
