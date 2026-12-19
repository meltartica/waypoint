//! `POST /v1/messages` and `/v1/messages/count_tokens` — the Anthropic native surface.
//!
//! Ported from `apps/api/src/routes/anthropic.ts`. Auth is `x-api-key` (or a Bearer key, or a
//! dashboard JWT — [`super::common::auth`] accepts all three in the documented precedence).
//!
//! ## What the surface owns
//!
//! Named SSE events (`event: message_start`, `content_block_delta`, …) ending in
//! `message_stop`, and an error envelope of `{type:"error",error:{type,message}}`. Both live
//! in `wp-proto`, so this file is: parse → branch → render.
//!
//! ## Reasoning is a `thinking` content block
//!
//! Not part of the answer text. `wp-proto`'s renderer owns the mapping; the test at the
//! bottom proves it is reachable through this route rather than only through the renderer.

use std::sync::Arc;

use axum::body::Bytes;
use axum::extract::{Request, State};
use axum::response::{IntoResponse, Response};
use axum::Json;
use serde_json::{json, Value};
use wp_adapters::TokenCounter;
use wp_proto::{anthropic, wire, Protocol};
use wp_types::{Message, MessageContent, Permission, StreamEvent};

use crate::state::AppState;

use super::common::{caller, json_body, protocol_error, CallerError, ProtocolAuth, RequestCancellation};
use super::generate::stream::{streaming, Surface};
use super::generate::{self, Meta};
use super::seams::request_seams;

/// The Anthropic surface's framing, held across the stream.
struct Anthropic {
    renderer: anthropic::Renderer,
}

impl Surface for Anthropic {
    fn open(&mut self) -> Vec<Bytes> {
        vec![self.renderer.start()]
    }

    fn render(&mut self, event: &StreamEvent) -> Vec<Bytes> {
        self.renderer.push(event)
    }

    fn close(&mut self) -> Vec<Bytes> {
        // `message_stop` is emitted by the renderer when it sees the terminal event; a
        // second one would close the client's parser twice.
        Vec::new()
    }
}

/// Does this request want the gateway's own tools?
fn wants_mcp(request: &wp_types::ChatRequest, mcp_default: bool) -> bool {
    request.mcp == Some(true)
        || request.mcp_servers.as_ref().is_some_and(|servers| !servers.is_empty())
        || (mcp_default && request.mcp != Some(false))
}

/// `POST /v1/messages`.
pub async fn messages(
    auth: Result<ProtocolAuth, CallerError>,
    RequestCancellation(cancellation): RequestCancellation,
    State(state): State<Arc<AppState>>,
    request: Request,
) -> Response {
    // Trap 2: the credential refusal is spelled here, in Anthropic's envelope, so a missing
    // key is `{type:"error"}` rather than the dashboard's `{success:false}`.
    if let Err(err) = auth {
        return err.in_protocol(Protocol::Anthropic);
    }
    let seams = request_seams(&state, &request);
    let caller = match caller(&request) {
        Ok(caller) => caller,
        Err(err) => return err.in_protocol(Protocol::Anthropic),
    };
    let limit = state.max_body_bytes() as usize;
    let body = match json_body(request, limit).await {
        Ok(body) => body,
        Err(err) => return err.in_protocol(Protocol::Anthropic),
    };
    let mut chat = match anthropic::parse_request(&body) {
        Ok(chat) => chat,
        Err(message) => return protocol_error(Protocol::Anthropic, 400, message, "invalid_request"),
    };

    if wants_mcp(&chat, caller.mcp_default) && !caller.may(Permission::McpInvoke) {
        return protocol_error(
            Protocol::Anthropic,
            403,
            "MCP tool invocation is not permitted for this account.",
            "permission_denied",
        );
    }

    let personalize = body.get("personalize").and_then(Value::as_bool);
    let question = wp_features::person::last_user_text(&chat.messages);
    let context = seams.people.context(caller.user_id.clone(), personalize).await;
    let personal = wp_features::person::personal_prompt(&context, &question, personalize);

    // Invariant 14: a stored answer ends the turn here, in Anthropic's own envelope, with
    // zero usage and before any attachment is ingested.
    if let Some(direct) = &personal.direct {
        return direct_answer(&chat, &direct.body);
    }

    // Invariant 15: ingest before the branch, and fail the whole request.
    match super::chat::attachments::block(&state, &body, &chat.model) {
        Ok(Some(prompt)) => super::chat::attachments::fold_into_messages(&mut chat.messages, &prompt),
        Ok(None) => {}
        Err(error) => return protocol_error(Protocol::Anthropic, 400, &error, "invalid_request"),
    }
    if let Some(system) = personal.system {
        chat.messages.insert(0, Message {
            role: wp_types::MessageRole::System,
            content: MessageContent::Text(system),
            name: None,
            tool_call_id: None,
            tool_calls: None,
        });
    }

    let meta = Meta {
        id: format!("msg_{}", state.now_ms()),
        model: chat.model.clone(),
        created: state.now_ms().div_euclid(1000),
    };
    if chat.stream == Some(true) {
        let surface = Anthropic {
            renderer: anthropic::Renderer::new(meta.id.clone(), meta.model.clone()),
        };
        return streaming(state, caller, chat, Protocol::Anthropic, cancellation, surface, None);
    }
    match generate::buffered(&state, &caller, &chat, &cancellation).await {
        Ok((response, _accounts)) => Json(anthropic::render_message(&response)).into_response(),
        Err(failure) => failure.render(Protocol::Anthropic),
    }
}

/// A stored quick answer in Anthropic's envelope: one `text` block, zero usage.
fn direct_answer(chat: &wp_types::ChatRequest, body: &str) -> Response {
    let payload = json!({
        "id": format!("msg_{}", chrono::Utc::now().timestamp_millis()),
        "type": "message",
        "role": "assistant",
        "model": chat.model,
        "content": [{ "type": "text", "text": body }],
        "stop_reason": "end_turn",
        "stop_sequence": null,
        // No model ran, so nothing is billed.
        "usage": { "input_tokens": 0, "output_tokens": 0 },
    });
    if chat.stream != Some(true) {
        return Json(payload).into_response();
    }
    let frames = [
        wire::sse_event("message_start", &json!({
            "type": "message_start",
            "message": { "content": [], "stop_reason": null, "usage": { "input_tokens": 0, "output_tokens": 0 } },
        })),
        wire::sse_event("content_block_delta", &json!({
            "type": "content_block_delta",
            "index": 0,
            "delta": { "type": "text_delta", "text": body },
        })),
        wire::sse_event("message_stop", &json!({ "type": "message_stop" })),
    ];
    let mut response = axum::body::Body::from(frames.concat()).into_response();
    for (name, value) in wire::streaming_headers(Protocol::Anthropic) {
        super::common::set_header(&mut response, name, value);
    }
    response
}

/// `POST /v1/messages/count_tokens`.
///
/// The approximation `wp-adapters`' `TokenCounter` documents, which is the same one the
/// dashboard's context panel shows: a count that disagreed with the panel would be worse
/// than an approximation.
pub async fn count_tokens(
    auth: Result<ProtocolAuth, CallerError>,
    State(state): State<Arc<AppState>>,
    request: Request,
) -> Response {
    if let Err(err) = auth {
        return err.in_protocol(Protocol::Anthropic);
    }
    let limit = state.max_body_bytes() as usize;
    let body = match json_body(request, limit).await {
        Ok(body) => body,
        Err(err) => return err.in_protocol(Protocol::Anthropic),
    };
    let chat = match anthropic::parse_request(&body) {
        Ok(chat) => chat,
        Err(message) => return protocol_error(Protocol::Anthropic, 400, message, "invalid_request"),
    };
    let counter = TokenCounter::new();
    Json(json!({ "input_tokens": counter.count_messages(&chat.messages) })).into_response()
}

#[cfg(test)]
mod tests;
