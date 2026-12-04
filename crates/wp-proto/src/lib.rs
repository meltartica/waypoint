//! The five protocol surfaces: pure request-in, bytes-out.
//!
//! One normalized core ([`wp_types::ChatRequest`], [`wp_types::ChatResponse`],
//! [`wp_types::StreamEvent`]) behind five wire protocols: OpenAI Chat
//! Completions, OpenAI Responses, Anthropic Messages, native Gemini and Ollama.
//!
//! Nothing in this crate performs I/O. No axum, no database, no provider call:
//! every function takes a parsed request body (or one normalized stream event)
//! and returns the exact bytes that protocol's clients parse. That is the whole
//! point of the split — wire fidelity is testable without a server, and the
//! eventual axum handler becomes a shim (`parse -> core -> render`).
//!
//! Three invariants are owned here instead of in a route:
//!
//! - **Every error uses its own protocol's envelope.**
//!   [`error::error_body`] is the single definition of all five, plus the
//!   mid-stream error frame each one uses once headers are committed. Getting the
//!   label wrong is not cosmetic: a 429 labelled an authentication failure tells
//!   a client to discard a working key and stop retrying.
//! - **Reasoning is a first-class event on all five surfaces.** [`reasoning`]
//!   holds the five mappings in one place; a surface that folds a scratchpad into
//!   its answer text passes every non-reasoning test and still leaks the model's
//!   thinking to the user.
//! - **A gateway-executed tool produces a result, never a second call.** Each
//!   renderer emits only its own "already ran" shape for
//!   [`wp_types::StreamEvent::ToolResult`]; re-emitting a `tool_call` row makes a
//!   client execute the same tool again.

#![deny(missing_docs)]
#![forbid(unsafe_code)]

pub mod anthropic;
pub mod error;
pub mod gemini;
pub mod ollama;
pub mod openai;
pub mod reasoning;
pub mod responses;
pub mod wire;

pub use error::{error_body, ErrorOptions};

/// Which wire protocol a response is rendered for.
///
/// Five surfaces, four error families: [`Protocol::Responses`] reuses the OpenAI
/// envelope because that is what a Codex client parses and what the TS route
/// passes to `protocolError`. [`Protocol::error_family`] is the one place that
/// collapse is written down, so no renderer repeats it.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum Protocol {
    /// OpenAI Chat Completions (`/v1/chat/completions`): SSE, ends `data: [DONE]`.
    OpenAi,
    /// OpenAI Responses (`/v1/responses`): named SSE events, ends `response.completed`.
    Responses,
    /// Anthropic Messages (`/v1/messages`): named SSE events, ends `message_stop`.
    Anthropic,
    /// Native Gemini (`/v1beta/models/:rest`): SSE `data:` frames, no terminator.
    Gemini,
    /// Ollama (`/api/chat`, `/api/generate`): **NDJSON**, never SSE.
    Ollama,
}

impl Protocol {
    /// Every surface, in the order the dashboard lists them. A `const` so a test
    /// can iterate the whole matrix; adding a variant without adding it here is
    /// caught by the table test in `error.rs`.
    pub const ALL: [Protocol; 5] = [
        Protocol::OpenAi,
        Protocol::Responses,
        Protocol::Anthropic,
        Protocol::Gemini,
        Protocol::Ollama,
    ];

    /// The lowercase name used in logs and route registration.
    pub fn wire_name(self) -> &'static str {
        match self {
            Protocol::OpenAi => "openai",
            Protocol::Responses => "responses",
            Protocol::Anthropic => "anthropic",
            Protocol::Gemini => "gemini",
            Protocol::Ollama => "ollama",
        }
    }

    /// Whether this surface streams as `text/event-stream` rather than NDJSON.
    pub fn is_sse(self) -> bool {
        self != Protocol::Ollama
    }

    /// The `Content-Type` of a streaming response.
    ///
    /// Ollama's is `application/x-ndjson`: its clients read one JSON object per
    /// line and choke on an `event:`/`data:` framing.
    pub fn content_type(self) -> &'static str {
        if self.is_sse() {
            "text/event-stream"
        } else {
            "application/x-ndjson"
        }
    }

    /// The envelope family this surface's errors use.
    ///
    /// [`Protocol::Responses`] answers in the OpenAI envelope: a Codex client
    /// parses `{error:{message,type,param,code}}`, and the TS route passes
    /// `"openai"` to `protocolError` for exactly that reason.
    pub fn error_family(self) -> Protocol {
        match self {
            Protocol::Responses => Protocol::OpenAi,
            other => other,
        }
    }
}
