//! `POST /v1/responses` — the OpenAI Responses surface.
//!
//! Ported from `apps/api/src/routes/responses.ts`. Named SSE events
//! (`response.created` → `response.output_text.delta` → `response.completed`), and the
//! **OpenAI** error envelope because that is what a Codex client parses —
//! `wp_proto::Protocol::error_family` is the one place that collapse is written down.
//!
//! ## `response.reasoning_summary_text.delta`, never `output_text`
//!
//! A reasoning token folded into `output_text` is the model's scratchpad rendered as its
//! answer. The summary channel exists so a client can show it separately, and the route test
//! proves it is reachable.

use std::sync::Arc;

use axum::body::Bytes;
use axum::extract::{Request, State};
use axum::response::{IntoResponse, Response};
use axum::Json;
use serde_json::{json, Value};
use wp_proto::{responses, wire, Protocol};
use wp_types::{Message, MessageContent, Permission, StreamEvent};

use crate::state::AppState;

use super::common::{caller, json_body, protocol_error, CallerError, ProtocolAuth, RequestCancellation};
use super::generate::stream::{streaming, Surface};
use super::generate::{self, Meta};
use super::seams::request_seams;

/// The Responses surface's framing, held across the stream.
struct Responses {
    renderer: responses::Renderer,
}

impl Surface for Responses {
    fn open(&mut self) -> Vec<Bytes> {
        vec![self.renderer.start()]
    }

    fn render(&mut self, event: &StreamEvent) -> Vec<Bytes> {
        self.renderer.push(event)
    }

    fn close(&mut self) -> Vec<Bytes> {
        // The renderer closes with `response.completed` on the terminal event.
        Vec::new()
    }
}

/// `POST /v1/responses`.
pub async fn create(
    auth: Result<ProtocolAuth, CallerError>,
    RequestCancellation(cancellation): RequestCancellation,
    State(state): State<Arc<AppState>>,
    request: Request,
) -> Response {
    // Trap 2: the credential refusal is OpenAI's envelope, never the dashboard's.
    if let Err(err) = auth {
        return err.in_protocol(Protocol::OpenAi);
    }
    let seams = request_seams(&state, &request);
    let caller = match caller(&request) {
        Ok(caller) => caller,
        Err(err) => return err.in_protocol(Protocol::OpenAi),
    };
    let limit = state.max_body_bytes() as usize;
    let body = match json_body(request, limit).await {
        Ok(body) => body,
        Err(err) => return err.in_protocol(Protocol::OpenAi),
    };
    let mut chat = match responses::parse_request(&body) {
        Ok(chat) => chat,
        Err(message) => return protocol_error(Protocol::OpenAi, 400, message, "validation_error"),
    };

    let wants_mcp = chat.mcp == Some(true)
        || chat.mcp_servers.as_ref().is_some_and(|servers| !servers.is_empty())
        || (caller.mcp_default && chat.mcp != Some(false));
    if wants_mcp && !caller.may(Permission::McpInvoke) {
        return protocol_error(
            Protocol::OpenAi,
            403,
            "MCP tool invocation is not permitted for this account.",
            "mcp_invoke_forbidden",
        );
    }

    let personalize = body.get("personalize").and_then(Value::as_bool);
    let question = wp_features::person::last_user_text(&chat.messages);
    let context = seams.people.context(caller.user_id.clone(), personalize).await;
    let personal = wp_features::person::personal_prompt(&context, &question, personalize);
    if let Some(direct) = &personal.direct {
        return direct_answer(&chat, &direct.body);
    }

    match super::chat::attachments::block(&state, &body, &chat.model) {
        Ok(Some(prompt)) => super::chat::attachments::fold_into_messages(&mut chat.messages, &prompt),
        Ok(None) => {}
        Err(error) => return protocol_error(Protocol::OpenAi, 400, &error, "attachment_error"),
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
        id: format!("resp_{}", state.now_ms()),
        model: chat.model.clone(),
        created: state.now_ms().div_euclid(1000),
    };
    if chat.stream == Some(true) {
        let surface = Responses {
            renderer: responses::Renderer::new(
                meta.id.clone(),
                meta.model.clone(),
                meta.created,
            ),
        };
        return streaming(state, caller, chat, Protocol::Responses, cancellation, surface, None);
    }
    match generate::buffered(&state, &caller, &chat, &cancellation).await {
        Ok((response, _accounts)) => {
            Json(responses::render_response(&response, meta.created, &body)).into_response()
        }
        Err(failure) => failure.render(Protocol::Responses.error_family()),
    }
}

/// A stored quick answer in the Responses envelope, with no usage.
fn direct_answer(chat: &wp_types::ChatRequest, body: &str) -> Response {
    let payload = json!({
        "id": format!("resp_{}", chrono::Utc::now().timestamp_millis()),
        "object": "response",
        "created_at": chrono::Utc::now().timestamp(),
        "status": "completed",
        "model": chat.model,
        "output": [{
            "type": "message",
            "role": "assistant",
            "content": [{ "type": "output_text", "text": body, "annotations": [] }],
        }],
        "usage": { "input_tokens": 0, "output_tokens": 0, "total_tokens": 0 },
        "waypoint": { "provider": "quick-answer", "latency_ms": 0 },
    });
    if chat.stream != Some(true) {
        return Json(payload).into_response();
    }
    let frames = [
        wire::sse_event("response.created", &json!({ "type": "response.created" })),
        wire::sse_event(
            "response.output_text.delta",
            &json!({ "type": "response.output_text.delta", "delta": body }),
        ),
        wire::sse_event(
            "response.completed",
            &json!({ "type": "response.completed", "response": payload }),
        ),
    ];
    let mut response = axum::body::Body::from(frames.concat()).into_response();
    for (name, value) in wire::streaming_headers(Protocol::Responses) {
        super::common::set_header(&mut response, name, value);
    }
    response
}

#[cfg(test)]
mod tests;
