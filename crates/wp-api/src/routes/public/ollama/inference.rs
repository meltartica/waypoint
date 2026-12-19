//! `/api/chat` and `/api/generate`: the two routes that spend money.
//!
//! Split from [`super`] at the 300-line budget, along the line that already separates the
//! public reads from the billable work. Three things are load-bearing here:
//!
//! - **Streaming is the default** (`stream !== false`), so a buffered-by-default handler would
//!   run a full generation for nearly every Ollama request and then discard it — invariant 1
//!   with a different name.
//! - **The frames are NDJSON**, one object per line, with no `data:` prefix: the surface's
//!   renderer owns that, so this file never builds a frame.
//! - **Reasoning goes on `message.thinking`**, never in `content`, which is the field
//!   `ollama run` prints as the answer.

use std::sync::Arc;

use axum::response::{IntoResponse, Response};
use axum::{extract::{Request, State}, Json};
use serde_json::{json, Value};
use wp_proto::Protocol;
use wp_types::Permission;

use crate::routes::public::common::{
    caller, json_body, protocol_error, CallerError, ProtocolAuth, RequestCancellation,
};
use crate::routes::public::generate::stream::streaming;
use crate::routes::public::generate;
use crate::routes::public::seams::request_seams;
use crate::state::AppState;

use super::{iso_now, ndjson_headers, Ollama};



/// `POST /api/chat`.
pub async fn chat(
    auth: Result<ProtocolAuth, CallerError>,
    RequestCancellation(cancellation): RequestCancellation,
    State(state): State<Arc<AppState>>,
    request: Request,
) -> Response {
    // Trap 2, and the sharpest case of it: Ollama's envelope is a **bare string** under
    // `error`. The generic gateway envelope is a body `ollama run` cannot parse at all.
    if let Err(err) = auth {
        return err.in_protocol(Protocol::Ollama);
    }
    let seams = request_seams(&state, &request);
    let caller = match caller(&request) {
        Ok(caller) => caller,
        Err(err) => return err.in_protocol(Protocol::Ollama),
    };
    let limit = state.max_body_bytes() as usize;
    let body = match json_body(request, limit).await {
        Ok(body) => body,
        Err(err) => return err.in_protocol(Protocol::Ollama),
    };
    let mut parsed = match wp_proto::ollama::parse_chat(&body) {
        Ok(parsed) => parsed,
        Err(message) => return protocol_error(Protocol::Ollama, 400, message, "invalid_request"),
    };
    let wants_mcp = parsed.mcp == Some(true)
        || parsed.mcp_servers.as_ref().is_some_and(|servers| !servers.is_empty())
        || (caller.mcp_default && parsed.mcp != Some(false));
    if wants_mcp && !caller.may(Permission::McpInvoke) {
        return protocol_error(
            Protocol::Ollama,
            403,
            "MCP tool invocation is not permitted for this account.",
            "permission_denied",
        );
    }
    // Ollama clients stream by default: `stream: false` is the opt-out.
    let wants_stream = parsed.stream != Some(false);

    let personalize = body.get("personalize").and_then(Value::as_bool);
    let question = wp_features::person::last_user_text(&parsed.messages);
    let context = seams.people.context(caller.user_id.clone(), personalize).await;
    let personal = wp_features::person::personal_prompt(&context, &question, personalize);
    if let Some(direct) = &personal.direct {
        return direct_answer(&parsed, &direct.body, wants_stream);
    }
    match crate::routes::public::chat::attachments::block(&state, &body, &parsed.model) {
        Ok(Some(prompt)) => {
            crate::routes::public::chat::attachments::fold_into_messages(&mut parsed.messages, &prompt)
        }
        Ok(None) => {}
        Err(error) => return protocol_error(Protocol::Ollama, 400, &error, "invalid_request"),
    }
    if let Some(system) = personal.system {
        parsed.messages.insert(0, wp_types::Message {
            role: wp_types::MessageRole::System,
            content: wp_types::MessageContent::Text(system),
            name: None,
            tool_call_id: None,
            tool_calls: None,
        });
    }

    if wants_stream {
        let surface = Ollama {
            model: parsed.model.clone(),
            created_at: iso_now(),
        };
        return streaming(state, caller, parsed, Protocol::Ollama, cancellation, surface, None);
    }
    match generate::buffered(&state, &caller, &parsed, &cancellation).await {
        Ok((response, _accounts)) => {
            let created = iso_now();
            let meta = wp_proto::ollama::OllamaMeta::new(&parsed.model, &created);
            Json(wp_proto::ollama::render_chat(&response, &meta)).into_response()
        }
        Err(failure) => failure.render(Protocol::Ollama),
    }
}

/// `POST /api/generate` — one prompt, no message list.
pub async fn generate(
    auth: Result<ProtocolAuth, CallerError>,
    RequestCancellation(cancellation): RequestCancellation,
    State(state): State<Arc<AppState>>,
    request: Request,
) -> Response {
    if let Err(err) = auth {
        return err.in_protocol(Protocol::Ollama);
    }
    let caller = match caller(&request) {
        Ok(caller) => caller,
        Err(err) => return err.in_protocol(Protocol::Ollama),
    };
    let limit = state.max_body_bytes() as usize;
    let body = match json_body(request, limit).await {
        Ok(body) => body,
        Err(err) => return err.in_protocol(Protocol::Ollama),
    };
    let parsed = match wp_proto::ollama::parse_generate(&body) {
        Ok(parsed) => parsed,
        Err(message) => return protocol_error(Protocol::Ollama, 400, message, "invalid_request"),
    };
    let wants_stream = parsed.stream == Some(true);
    match generate::buffered(&state, &caller, &parsed, &cancellation).await {
        Ok((response, _accounts)) => {
            let created = iso_now();
            let meta = wp_proto::ollama::OllamaMeta::new(&parsed.model, &created);
            if !wants_stream {
                return Json(wp_proto::ollama::render_generate(&response, &meta)).into_response();
            }
            let frames = wp_proto::ollama::render_generate_stream(&response, &meta);
            let mut response = axum::body::Body::from(frames.concat()).into_response();
            ndjson_headers(&mut response);
            response
        }
        Err(failure) => failure.render(Protocol::Ollama),
    }
}

/// A stored quick answer in Ollama's own shape: NDJSON when streaming, one object otherwise.
fn direct_answer(chat: &wp_types::ChatRequest, body: &str, stream: bool) -> Response {
    let created_at = iso_now();
    let line = json!({
        "model": chat.model,
        "created_at": created_at,
        "message": { "role": "assistant", "content": body },
        "done": true,
    });
    if !stream {
        return Json(line).into_response();
    }
    let mut response =
        axum::body::Body::from(wp_proto::wire::ndjson_line(&line)).into_response();
    ndjson_headers(&mut response);
    response
}
