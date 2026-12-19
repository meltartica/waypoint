//! `POST /v1beta/models/{model}:{method}` — the Gemini native surface.
//!
//! Ported from `apps/api/src/routes/gemini.ts`. Auth is `x-goog-api-key` or `?key=`, which is
//! why this surface alone accepts a credential in the query string: Gemini's own clients put
//! it there.
//!
//! ## Invariant 7: ONE wildcard handler, and the suffix is data
//!
//! Hono will not expose a param spanning an escaped `:method` suffix, and it dispatches to the
//! **first** matching pattern — so two registrations on the same path shadow each other. axum
//! has the same constraint for a different reason (a parameter cannot span a literal `:`
//! inside a segment without one greedy `{*rest}`), so this surface registers one catch-all and
//! splits the segment: [`wp_proto::gemini::parse_path`] decides the method **before** the model
//! id is trusted, and `models/gemini-2.5:generateContent` and `gemini-2.5:generateContent` both
//! resolve to `gemini-2.5`.
//!
//! ## Reasoning is a `thought: true` part
//!
//! Which is how a Gemini client separates thinking from the answer. Folding it into a plain
//! `text` part renders the scratchpad to the user.

use std::sync::Arc;

use axum::body::Bytes;
use axum::extract::{Path, Request, State};
use axum::response::{IntoResponse, Response};
use axum::Json;
use serde_json::{json, Value};
use wp_proto::{gemini, wire, Protocol};
use wp_types::{Permission, ProviderName, StreamEvent};

use crate::state::AppState;

use super::common::{caller, json_body, protocol_error, CallerError, GeminiAuth, RequestCancellation};
use super::generate::stream::{streaming, Surface};
use super::generate::{self, Meta};
use super::seams::request_seams;

pub mod request;

/// The Gemini surface's framing, held across the stream.
struct Gemini {
    renderer: gemini::Renderer,
}

impl Surface for Gemini {
    fn open(&mut self) -> Vec<Bytes> {
        // Gemini has no opening frame and no terminator: each `data:` is a whole candidate.
        Vec::new()
    }

    fn render(&mut self, event: &StreamEvent) -> Vec<Bytes> {
        self.renderer.push(event)
    }

    fn close(&mut self) -> Vec<Bytes> {
        Vec::new()
    }
}

/// `POST /v1beta/models/{*rest}`.
pub async fn generate(
    auth: Result<GeminiAuth, CallerError>,
    RequestCancellation(cancellation): RequestCancellation,
    State(state): State<Arc<AppState>>,
    Path(rest): Path<String>,
    request: Request,
) -> Response {
    // Trap 2: a missing credential is `{error:{code,message,status:"UNAUTHENTICATED"}}`.
    // Left to the extractor's own rendering it carried no `status` at all, which is a body
    // no Gemini client can classify.
    if let Err(err) = auth {
        return err.in_protocol(Protocol::Gemini);
    }
    let seams = request_seams(&state, &request);
    let caller = match caller(&request) {
        Ok(caller) => caller,
        Err(err) => return err.in_protocol(Protocol::Gemini),
    };
    // The method is decided before the model id is trusted, so a 404 never depends on how odd
    // the id looks.
    let path = match gemini::parse_path(&rest) {
        Ok(path) => path,
        Err(message) => return protocol_error(Protocol::Gemini, 404, message, "not_found"),
    };
    let limit = state.max_body_bytes() as usize;
    let body = match json_body(request, limit).await {
        Ok(body) => body,
        Err(err) => return err.in_protocol(Protocol::Gemini),
    };
    let mut chat = match request::parse(&path.model, path.method, &body) {
        Ok(chat) => chat,
        Err(message) => return protocol_error(Protocol::Gemini, 400, message, "invalid_argument"),
    };

    let wants_mcp = chat.mcp == Some(true)
        || chat.mcp_servers.as_ref().is_some_and(|servers| !servers.is_empty())
        || (caller.mcp_default && chat.mcp != Some(false));
    if wants_mcp && !caller.may(Permission::McpInvoke) {
        return protocol_error(
            Protocol::Gemini,
            403,
            "MCP tool invocation is not permitted for this account.",
            "permission_denied",
        );
    }

    let personalize = body.get("personalize").and_then(Value::as_bool);
    let question = wp_features::person::last_user_text(&chat.messages);
    let context = seams.people.context(caller.user_id.clone(), personalize).await;
    let personal = wp_features::person::personal_prompt(&context, &question, personalize);
    if let Some(direct) = &personal.direct {
        return direct_answer(&chat, &direct.body, path.method);
    }

    match super::chat::attachments::block(&state, &body, &chat.model) {
        Ok(Some(prompt)) => super::chat::attachments::fold_into_messages(&mut chat.messages, &prompt),
        Ok(None) => {}
        Err(error) => return protocol_error(Protocol::Gemini, 400, &error, "invalid_argument"),
    }
    if let Some(system) = personal.system {
        chat.messages.insert(0, wp_types::Message {
            role: wp_types::MessageRole::System,
            content: wp_types::MessageContent::Text(system),
            name: None,
            tool_call_id: None,
            tool_calls: None,
        });
    }

    let meta = Meta {
        id: format!("gemini-{}", state.now_ms()),
        model: chat.model.clone(),
        created: state.now_ms().div_euclid(1000),
    };
    if path.method == gemini::Method::StreamGenerateContent {
        let surface = Gemini { renderer: gemini::Renderer::new(meta.model.clone()) };
        return streaming(state, caller, chat, Protocol::Gemini, cancellation, surface, None);
    }
    match generate::buffered(&state, &caller, &chat, &cancellation).await {
        Ok((response, _accounts)) => Json(gemini::render_response(&response)).into_response(),
        Err(failure) => failure.render(Protocol::Gemini),
    }
}

/// A stored quick answer in Gemini's envelope: one whole candidate, zero usage metadata.
fn direct_answer(chat: &wp_types::ChatRequest, body: &str, method: gemini::Method) -> Response {
    let payload = json!({
        "candidates": [{
            "content": { "role": "model", "parts": [{ "text": body }] },
            "finishReason": "STOP",
            "index": 0,
        }],
        "usageMetadata": { "promptTokenCount": 0, "candidatesTokenCount": 0, "totalTokenCount": 0 },
        "modelVersion": chat.model,
    });
    if method == gemini::Method::GenerateContent {
        return Json(payload).into_response();
    }
    let mut response = axum::body::Body::from(wire::sse_data(&payload)).into_response();
    for (name, value) in wire::streaming_headers(Protocol::Gemini) {
        super::common::set_header(&mut response, name, value);
    }
    response
}

/// `GET /v1beta/models` — the Gemini-shaped listing. Public, like `/v1/models`.
pub async fn list_models(State(state): State<Arc<AppState>>, request: Request) -> Response {
    let seams = request_seams(&state, &request);
    let listing = super::models::cached_listing(&state, &seams).await;
    let mut models: Vec<Value> = listing
        .accounts
        .iter()
        .flat_map(|account| {
            account.models.iter().map(move |model| {
                json!({
                    "name": format!("models/{model}"),
                    "displayName": model,
                    "supportedGenerationMethods": ["generateContent", "streamGenerateContent", "countTokens"],
                    "provider": account.provider.as_str(),
                })
            })
        })
        .collect();
    for alias in listing.aliases.iter().filter(|alias| alias.enabled) {
        let target = listing
            .catalog
            .entries()
            .iter()
            .find(|entry| entry.id == alias.target);
        let described = alias.description.as_deref().filter(|text| !text.is_empty());
        let mut entry = json!({
            "name": format!("models/{}", alias.alias),
            "displayName": described
                .map(str::to_owned)
                .unwrap_or_else(|| format!("{} ({})", alias.alias, alias.target)),
            "inputTokenLimit": target.and_then(|entry| entry.context_limit).unwrap_or(0),
            "outputTokenLimit": target.and_then(|entry| entry.output_limit).unwrap_or(0),
            "supportedGenerationMethods": ["generateContent", "streamGenerateContent"],
        });
        if let Some(description) = described {
            entry["description"] = json!(description);
        }
        models.push(entry);
    }
    let _: ProviderName = ProviderName::Google;
    Json(json!({ "models": models })).into_response()
}

#[cfg(test)]
mod tests;
