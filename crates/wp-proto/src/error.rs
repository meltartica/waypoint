//! Every protocol's error envelope, defined ONCE.
//!
//! Four protocol families sit behind five surfaces and each one's clients parse
//! their own error shape: Waypoint's `{success:false}` breaks all of them. This
//! module is the only place an error body may be constructed; a renderer that
//! needs one calls [`error_body`], and a renderer whose headers are already
//! committed calls [`stream_error`].
//!
//! The **class follows the status**, never a constant default. An earlier version
//! hard-coded the 401 spellings, so a 429 came back labelled
//! `authentication_error` / `invalid_api_key` — advice to discard a working key
//! and stop retrying, exactly backwards for a rate limit — and a 400 or 502 was
//! labelled `invalid_api_key` too. 401 and 403 are likewise distinct: 401 means
//! "this credential is not valid", 403 means "it is valid and does not allow
//! this", and the model-policy and MCP-permission gates both produce 403.
//!
//! Anthropic and Gemini have closed, spec-defined vocabularies for their
//! classification field, so a caller's `code` override is applied only where a
//! client actually reads it: the OpenAI-compatible surface.

use bytes::Bytes;
use serde_json::{json, Value};

use crate::wire::{ndjson_line, sse_data, sse_event};
use crate::Protocol;

/// The `code` for a body over the size cap. Supplied by the admission layer as a
/// 413's overriding code; also the default here, so a 413 built without it is
/// still labelled correctly.
pub const CODE_REQUEST_TOO_LARGE: &str = "request_too_large";

/// The `code` for a key restricted away from a model. Produced as a 403 override
/// by the key-policy gate; a 403 is never an authentication failure.
pub const CODE_MODEL_NOT_ALLOWED: &str = "model_not_allowed";

/// What an HTTP status *means* to a client, independent of protocol.
///
/// Deriving this once is what stops a per-protocol `if` chain from drifting: the
/// label a client retries on lives in one match, not four.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ErrorClass {
    /// 401: the credential is not valid.
    Authentication,
    /// 403: the credential is valid and does not permit this.
    Permission,
    /// 429: slow down. Never a credential problem.
    RateLimit,
    /// 413: the body is over the size cap.
    TooLarge,
    /// 5xx: the provider or the gateway failed.
    Upstream,
    /// 404: no such model or route.
    NotFound,
    /// Everything else: the request itself is malformed.
    InvalidRequest,
}

/// Classify an HTTP status.
///
/// Order matters: the 5xx range is checked before the "everything else" arm, and
/// 413 is checked before the generic 4xx arm so a size cap never reads as a
/// malformed request.
pub fn class_of(status: u16) -> ErrorClass {
    match status {
        401 => ErrorClass::Authentication,
        403 => ErrorClass::Permission,
        404 => ErrorClass::NotFound,
        413 => ErrorClass::TooLarge,
        429 => ErrorClass::RateLimit,
        s if s >= 500 => ErrorClass::Upstream,
        _ => ErrorClass::InvalidRequest,
    }
}

/// Optional per-call fields of an error envelope.
///
/// A named struct rather than two more positional arguments: `param` and `code`
/// are both rare, and the `code` override is meaningful on the OpenAI envelope
/// only (Anthropic and Gemini vocabularies are closed).
#[derive(Debug, Clone, Copy, Default)]
pub struct ErrorOptions<'a> {
    /// The OpenAI `param` field, naming the offending request member.
    pub param: Option<&'a str>,
    /// The OpenAI `code` field override, e.g. [`CODE_MODEL_NOT_ALLOWED`].
    pub code: Option<&'a str>,
}

impl<'a> ErrorOptions<'a> {
    /// No overrides.
    pub fn new() -> Self {
        Self::default()
    }

    /// Set the OpenAI `param` field.
    pub fn param(mut self, param: &'a str) -> Self {
        self.param = Some(param);
        self
    }

    /// Set the OpenAI `code` field.
    pub fn code(mut self, code: &'a str) -> Self {
        self.code = Some(code);
        self
    }
}

/// The classification field of `p`'s envelope for `status`.
///
/// Returns the empty string for Ollama, whose envelope is a bare `{error: text}`
/// with no classification at all — a client cannot misread a label it is never
/// given.
pub fn error_type(p: Protocol, status: u16) -> &'static str {
    let class = class_of(status);
    match p.error_family() {
        Protocol::Anthropic => match class {
            ErrorClass::Authentication => "authentication_error",
            ErrorClass::Permission => "permission_error",
            ErrorClass::RateLimit => "rate_limit_error",
            ErrorClass::Upstream => "api_error",
            _ => "invalid_request_error",
        },
        Protocol::Gemini => match class {
            ErrorClass::Authentication => "UNAUTHENTICATED",
            ErrorClass::Permission => "PERMISSION_DENIED",
            ErrorClass::RateLimit => "RESOURCE_EXHAUSTED",
            ErrorClass::Upstream => "INTERNAL",
            ErrorClass::NotFound => "NOT_FOUND",
            _ => "INVALID_ARGUMENT",
        },
        Protocol::OpenAi => match class {
            ErrorClass::RateLimit => "rate_limit_error",
            ErrorClass::Upstream => "api_error",
            _ => "invalid_request_error",
        },
        // `Protocol::Ollama` and the `Responses`-collapsed case both land here;
        // Ollama's envelope carries no type string.
        _ => "",
    }
}

/// The OpenAI envelope's default `code` for a status, before any override.
fn openai_code(status: u16) -> &'static str {
    match class_of(status) {
        ErrorClass::Authentication => "invalid_api_key",
        ErrorClass::Permission => "permission_denied",
        ErrorClass::RateLimit => "rate_limit_exceeded",
        ErrorClass::TooLarge => CODE_REQUEST_TOO_LARGE,
        ErrorClass::Upstream => "provider_error",
        _ => "invalid_request_error",
    }
}

/// Build the error body for `p`.
///
/// `status` decides the class (see [`class_of`]); `message` is echoed verbatim.
/// `opts.param` and `opts.code` apply to the OpenAI envelope only — the other
/// three have closed vocabularies, where inventing a value is worse than reusing
/// the generic one.
pub fn error_body(
    p: Protocol,
    status: u16,
    message: &str,
    opts: ErrorOptions<'_>,
) -> Value {
    match p.error_family() {
        Protocol::Anthropic => json!({
            "type": "error",
            "error": { "type": error_type(p, status), "message": message },
        }),
        Protocol::Gemini => json!({
            "error": {
                "code": status,
                "message": message,
                "status": error_type(p, status),
            },
        }),
        Protocol::OpenAi => {
            json!({
                "error": {
                    "message": message,
                    "type": error_type(p, status),
                    "param": opts.param.map(Value::from).unwrap_or(Value::Null),
                    "code": opts.code.unwrap_or_else(|| openai_code(status)),
                },
            })
        }
        // Ollama: a bare string. No envelope, no classification, no status echo.
        _ => json!({ "error": message }),
    }
}

/// The headers of an error response: JSON, and nothing hop-by-hop.
pub fn error_headers() -> Vec<(&'static str, &'static str)> {
    vec![("Content-Type", "application/json")]
}

/// The error frame for a stream whose headers are already committed.
///
/// Once a streaming response has started the status cannot change, so every
/// surface reports a mid-stream failure as its own in-band frame instead. These
/// are deliberately **not** [`error_body`] output: the OpenAI and Responses frames
/// carry only a message (a client that sees `type: "authentication_error"` mid
/// stream would act on it), and Gemini hard-codes the 502/`INTERNAL` pair.
pub fn stream_error(p: Protocol, message: &str) -> Bytes {
    match p {
        Protocol::OpenAi => sse_data(&json!({ "error": { "message": message } })),
        Protocol::Responses => sse_event("error", &json!({ "type": "error", "message": message })),
        Protocol::Anthropic => sse_event(
            "error",
            &json!({
                "type": "error",
                "error": { "type": "api_error", "message": message },
            }),
        ),
        Protocol::Gemini => sse_data(&json!({
            "error": { "code": 502, "message": message, "status": "INTERNAL" },
        })),
        Protocol::Ollama => ndjson_line(&json!({ "error": message })),
    }
}
