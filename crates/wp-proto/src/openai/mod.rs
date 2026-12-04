//! OpenAI Chat Completions — the surface a coding agent points at.
//!
//! SSE only: chunks are `object: "chat.completion.chunk"` frames and the stream
//! ends with the `data: [DONE]` sentinel exactly once. Three files, three
//! concerns: [`request`] parses the wire body into the normalized request,
//! [`chunk`] renders one stream event, [`response`] renders a buffered answer.
//!
//! The buffered and streaming bodies differ in ways clients depend on: a turn that
//! only called tools reports `content: null` when buffered and never sends a
//! `content` delta when streamed, and a streamed `finish_reason` rides a chunk
//! whose delta is empty.

pub mod chunk;
pub mod request;
pub mod response;

pub use chunk::{opening as opening_chunk, render as render_chunk, stream, terminator, ChunkMeta};
pub use request::parse_request;
pub use response::render_response;

use wp_types::FinishReason;

/// The `finish_reason` spelling OpenAI clients switch on.
///
/// `ToolCalls` is load-bearing: a turn that called tools must say `tool_calls` or
/// the client's agent loop stops after one step and answers with an empty reply.
pub fn finish_reason(reason: FinishReason) -> &'static str {
    match reason {
        FinishReason::Stop => "stop",
        FinishReason::Length => "length",
        FinishReason::Error => "error",
        FinishReason::ContentFilter => "content_filter",
        FinishReason::ToolCalls => "tool_calls",
    }
}
