//! `POST /v1/chat/completions` — the OpenAI-compatible surface.
//!
//! Ported from `apps/api/src/routes/chat.ts`. This is the surface a coding agent points at,
//! which is why it accepts a **gateway key** as well as a dashboard JWT: with a JWT-only
//! guard no API key could reach it at all, and the key-implied MCP default could never fire.
//!
//! ## The order inside the handler
//!
//! ```text
//! parse → MCP gate → personalization → [direct answer ends the turn] → ingest → branch
//! ```
//!
//! Every position is load-bearing:
//!
//! - **Personalization before ingest** (invariant 14). A `direct` quick answer is stored
//!   text, so extracting a file — and possibly paying a vision model — for a reply that
//!   never reaches a model is waste, and the answer could be returned before the work.
//! - **Ingest before the branch** (invariant 15). The request's shape depends on what the
//!   target model can accept, so it must be resolved before either path contacts anybody,
//!   and an ingest failure must fail the whole request.
//! - **The branch is last.** Awaited-before-the-branch is exactly the bug that made every
//!   streamed request run a silent full generation first (`AGENTS.md` §6).
//!
//! ## What this route does not carry
//!
//! `GET /v1/chat/context` (the composer's token estimate) is a dashboard read and is not
//! ported here; it needs the personalization loader and the tool-definition sizes, both of
//! which are dashboard concerns.

use std::sync::Arc;

use axum::body::Bytes;
use axum::extract::{Request, State};
use axum::response::{IntoResponse, Response};
use axum::Json;
use serde_json::json;
use wp_proto::{openai, wire, Protocol};
use wp_features::agent::McpContext;
use wp_types::{ChatRequest, Permission, StreamEvent};

use crate::state::AppState;
use crate::wiring::mcp_servers;

use super::common::{caller, json_body, protocol_error, CallerError, ProtocolAuth, RequestCancellation};
use super::generate::stream::{streaming, Surface};
use super::generate::{self, Failure, Meta};
use super::seams::request_seams;

pub mod attachments;
mod preflight;

#[cfg(test)]
mod tests;

/// The OpenAI surface's chunk framing, held across the stream.
struct OpenAi {
    id: String,
    model: String,
    created: i64,
}

impl Surface for OpenAi {
    fn open(&mut self) -> Vec<Bytes> {
        let meta = openai::ChunkMeta::new(&self.id, &self.model, self.created);
        vec![openai::opening_chunk(&meta)]
    }

    fn render(&mut self, event: &StreamEvent) -> Vec<Bytes> {
        let meta = openai::ChunkMeta::new(&self.id, &self.model, self.created);
        openai::render_chunk(event, &meta)
    }

    fn close(&mut self) -> Vec<Bytes> {
        vec![openai::chunk::terminator()]
    }
}

/// Does this request want the MCP agent loop?
///
/// The key's own default implies it for clients that cannot send this Waypoint-only field,
/// and an explicit `mcp: false` still opts out per request. The permission check runs either
/// way: a key cannot grant what its owner's role does not have.
fn wants_mcp(request: &ChatRequest, caller_mcp_default: bool) -> bool {
    let explicit = request.mcp == Some(true)
        || request.mcp_servers.as_ref().is_some_and(|servers| !servers.is_empty());
    explicit || (caller_mcp_default && request.mcp != Some(false))
}

/// `POST /v1/chat/completions`.
pub async fn completions(
    auth: Result<ProtocolAuth, CallerError>,
    RequestCancellation(cancellation): RequestCancellation,
    State(state): State<Arc<AppState>>,
    request: Request,
) -> Response {
    // Trap 2: the refusal is rendered in OpenAI's envelope by the handler, not by the
    // extractor, which would have answered `{success:false}`.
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
    let mut request = match openai::parse_request(&body) {
        Ok(request) => request,
        Err(message) => {
            return protocol_error(Protocol::OpenAi, 400, message, "validation_error");
        }
    };

    // The MCP gate, at the request boundary so no code path reaches execution without it.
    let wants = wants_mcp(&request, caller.mcp_default);
    if wants && !caller.may(Permission::McpInvoke) {
        return mcp_refusal(&request, caller.mcp_default);
    }

    if let Some(answer) =
        preflight::preflight(&state, &seams, &caller.user_id, &body, &mut request).await
    {
        return answer;
    }

    let meta = Meta {
        id: format!("chatcmpl-{}", state.now_ms()),
        model: request.model.clone(),
        created: state.now_ms().div_euclid(1000),
    };

    // The tool surface, resolved once and before the branch so both paths get the same one.
    let mcp = tool_surface(&state, &request, wants).await;

    // **Invariant 1: the branch, and nothing before it.** `request.stream` decides which
    // single provider call happens; neither path can reach the other's.
    if request.stream == Some(true) {
        let surface = OpenAi {
            id: meta.id.clone(),
            model: meta.model.clone(),
            created: meta.created,
        };
        return streaming(
            state,
            caller,
            request,
            Protocol::OpenAi,
            cancellation,
            surface,
            mcp,
        );
    }
    let outcome = match &mcp {
        // A tool-using buffered turn runs the loop, which may contact the provider
        // several times; a plain one is the single call it always was.
        Some(context) => {
            generate::agent::buffered(&state, &caller, &request, &cancellation, context).await
        }
        None => generate::buffered(&state, &caller, &request, &cancellation).await,
    };
    match outcome {
        Ok((response, _accounts)) => {
            Json(openai::render_response(&response, meta.created)).into_response()
        }
        Err(failure) => failure.render(Protocol::OpenAi),
    }
}

/// The 403 for a key that may not run gateway tools.
///
/// Two messages, because there are two causes: a key whose owner's role forbids MCP, and a key
/// whose own `mcpDefault` implied the loop. One sentence for both told a client to ask for
/// permission it already had.
fn mcp_refusal(request: &ChatRequest, mcp_default: bool) -> Response {
    let message = if mcp_default && request.mcp.is_none() {
        "MCP tool invocation is not permitted for this key's owner."
    } else {
        "MCP tool invocation is not permitted for this account."
    };
    let body = json!({
        "error": {
            "message": message,
            "type": "invalid_request_error",
            "param": "mcp",
            "code": "mcp_invoke_forbidden",
        },
    });
    (axum::http::StatusCode::FORBIDDEN, Json(body)).into_response()
}

/// The tool surface for a turn that asks for one, or `None` for a turn that runs no tool.
///
/// `web_search` and `python` are gateway calls too: a request asking for either has a tool the
/// gateway must run with no MCP server involved, and asking for one enters the loop. Only an MCP
/// request pays a `tools/list` round trip per server, which is why `wants` and not `gateway`
/// decides whether a context is loaded.
async fn tool_surface(
    state: &Arc<AppState>,
    request: &ChatRequest,
    wants: bool,
) -> Option<McpContext> {
    let gateway = wants || request.web_search == Some(true) || request.python == Some(true);
    if !gateway {
        return None;
    }
    if !wants {
        return Some(McpContext::default());
    }
    let transport = mcp_servers::AnyTransport::new((*state.features.mcp_http).clone());
    Some(mcp_servers::context(&state.infra.pool, &transport, request.mcp_servers.as_deref()).await)
}

/// A stored quick answer, in this surface's envelope, with no usage at all.
///
/// `waypoint.provider: "quick-answer"` is what tells the dashboard this turn cost nothing:
/// a row of zeros with a real provider name would be indistinguishable from a free model.
fn direct_answer(request: &ChatRequest, body: &str, title: &str) -> Response {
    let created = chrono::Utc::now().timestamp();
    let id = format!("chatcmpl-{created}");
    let usage = json!({ "prompt_tokens": 0, "completion_tokens": 0, "total_tokens": 0 });
    if request.stream == Some(true) {
        let meta = openai::ChunkMeta::new(&id, &request.model, created);
        let mut frames = vec![openai::opening_chunk(&meta)];
        frames.push(wire::sse_data(&json!({
            "id": id,
            "object": "chat.completion.chunk",
            "created": created,
            "model": request.model,
            "choices": [{ "index": 0, "delta": { "content": body }, "finish_reason": null }],
        })));
        frames.push(wire::sse_data(&json!({
            "id": id,
            "object": "chat.completion.chunk",
            "created": created,
            "model": request.model,
            "choices": [{ "index": 0, "delta": {}, "finish_reason": "stop" }],
        })));
        frames.push(openai::chunk::terminator());
        let mut response = axum::body::Body::from(frames.concat()).into_response();
        for (name, value) in wire::streaming_headers(Protocol::OpenAi) {
            super::common::set_header(&mut response, name, value);
        }
        return response;
    }
    Json(json!({
        "id": id,
        "object": "chat.completion",
        "created": created,
        "model": request.model,
        "choices": [{
            "index": 0,
            "message": { "role": "assistant", "content": body },
            "finish_reason": "stop",
        }],
        // No model ran, so there is nothing to bill and nothing to attribute.
        "usage": usage,
        "waypoint": { "provider": "quick-answer", "latency_ms": 0, "quick_answer": title },
    }))
    .into_response()
}

/// A refusal rendered in a protocol envelope is
/// [`super::common::CallerError::in_protocol`]'s job; this alias keeps the import list short
/// for the surfaces that only ever answer in OpenAI's envelope.
pub type RouteFailure = Failure;
