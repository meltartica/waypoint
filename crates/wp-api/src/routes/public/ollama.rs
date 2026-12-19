//! `/api/*` — the Ollama surface: the four public reads, and the framing they share.
//!
//! Ported from `apps/api/src/routes/ollama.ts`. Two things define this surface and both are
//! wire-format facts rather than preferences:
//!
//! ## Invariant 8: NDJSON, never SSE
//!
//! Ollama's clients read **one JSON object per line**, with no `data:` prefix and no blank line.
//! An SSE frame here is a client-visible protocol violation, not a cosmetic difference — which
//! is why the content type is `application/x-ndjson` and why `wp-proto`'s Ollama renderer is the
//! only thing that produces a frame.
//!
//! ## The reads are public, the generations are not
//!
//! `/api/version`, `/api/tags`, `/api/ps` and `/api/show` answer with no credential, matching
//! `/v1/models`: a client that has not been configured yet must be able to discover what the
//! host offers, and none of those routes touches a provider or a secret. `/api/chat` and
//! `/api/generate` **do** require one, because they spend money — they live in [`inference`].

use std::sync::Arc;

use axum::body::Bytes;
use axum::extract::{Request, State};
use axum::response::{IntoResponse, Response};
use axum::Json;
use serde_json::{json, Value};
use wp_proto::wire;
use wp_types::StreamEvent;

use crate::state::AppState;

use super::common::json_body;
use super::seams::request_seams;

pub mod inference;

pub use inference::{chat, generate};

/// The Ollama surface's framing, held across the stream.
pub struct Ollama {
    /// The model, echoed on every line.
    pub model: String,
    /// The RFC 3339 timestamp, echoed on every line.
    pub created_at: String,
}

impl Ollama {
    /// The metadata every line repeats.
    fn meta(&self) -> wp_proto::ollama::OllamaMeta<'_> {
        wp_proto::ollama::OllamaMeta::new(&self.model, &self.created_at)
    }
}

impl crate::routes::public::generate::stream::Surface for Ollama {
    fn open(&mut self) -> Vec<Bytes> {
        // No opening line: Ollama's format is one object per event, and a client counts
        // `eval_count` over them.
        Vec::new()
    }

    fn render(&mut self, event: &StreamEvent) -> Vec<Bytes> {
        let meta = self.meta();
        wp_proto::ollama::ndjson::render(event, &meta)
    }

    fn close(&mut self) -> Vec<Bytes> {
        Vec::new()
    }
}

/// A pseudo size derived from the id, so a caller's `size` is stable rather than random.
pub(crate) fn pseudo_size(id: &str) -> i64 {
    let mut hash: i64 = 0;
    for byte in id.bytes() {
        hash = (hash * 31 + i64::from(byte)) % 1_000_000;
    }
    1_000_000_000 + hash * 1000
}

/// A pseudo digest derived from the id: 64 hex characters, as `ollama list` prints.
pub(crate) fn pseudo_digest(id: &str) -> String {
    let mut hash: u32 = 5381;
    for byte in id.bytes() {
        hash = hash.wrapping_mul(33).wrapping_add(u32::from(byte));
    }
    format!("{hash:08x}").repeat(8)
}

/// One `/api/tags` entry.
fn tag_entry(model: &str) -> Value {
    json!({
        "name": format!("{model}:latest"),
        "model": format!("{model}:latest"),
        "modified_at": "1970-01-01T00:00:00Z",
        "size": pseudo_size(model),
        "digest": pseudo_digest(model),
        "details": {
            "parent_model": "",
            "format": "gguf",
            "family": "llama",
            "families": ["llama"],
            "parameter_size": "7B",
            "quantization_level": "Q4_K_M",
        },
    })
}

/// `GET /api/version`.
pub async fn version() -> Response {
    Json(json!({ "version": "0.0.0-waypoint" })).into_response()
}

/// `GET /api/ps` — nothing is resident: this gateway is stateless.
pub async fn ps() -> Response {
    Json(json!({ "models": [] })).into_response()
}

/// `GET /api/tags` — the model list, in Ollama's shape. Public.
pub async fn tags(State(state): State<Arc<AppState>>, request: Request) -> Response {
    let seams = request_seams(&state, &request);
    let listing = super::models::cached_listing(&state, &seams).await;
    let mut models: Vec<Value> = Vec::new();
    for account in &listing.accounts {
        for model in &account.models {
            let tag = format!("{model}:latest");
            if !models.iter().any(|entry| entry["model"] == json!(tag)) {
                models.push(tag_entry(model));
            }
        }
    }
    for alias in &listing.aliases {
        let tag = format!("{}:latest", alias.alias);
        if alias.enabled && !models.iter().any(|entry| entry["model"] == json!(tag)) {
            models.push(tag_entry(&alias.alias));
        }
    }
    Json(json!({ "models": models })).into_response()
}

/// `POST /api/show` — one model's details. Public, like `/api/tags`.
pub async fn show(State(state): State<Arc<AppState>>, request: Request) -> Response {
    let limit = state.max_body_bytes() as usize;
    let seams = request_seams(&state, &request);
    let body = match json_body(request, limit).await {
        Ok(body) => body,
        Err(err) => return err.into_response(),
    };
    let requested = body
        .get("model")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .trim_end_matches(":latest")
        .to_owned();
    let listing = super::models::cached_listing(&state, &seams).await;
    let resolved = {
        let index = wp_admin::catalog::aliases::index(&listing.aliases);
        wp_admin::catalog::aliases::resolve(&index, &requested).cloned()
    };
    let target = resolved
        .as_ref()
        .map_or(requested.as_str(), |alias| alias.target.as_str());
    let known = listing
        .accounts
        .iter()
        .any(|account| account.models.iter().any(|model| model == target))
        || listing
            .catalog
            .entries()
            .iter()
            .any(|entry| entry.id == target);
    if !known {
        return (
            axum::http::StatusCode::NOT_FOUND,
            Json(json!({ "error": format!("model '{requested}' not found") })),
        )
            .into_response();
    }
    let mut response = json!({
        "license": "",
        "modelfile": format!("FROM {target}"),
        "parameters": "num_ctx 8192",
        "template": "{{ .Prompt }}",
        "details": {
            "parent_model": "",
            "format": "gguf",
            "family": "llama",
            "families": ["llama"],
            "parameter_size": "7B",
            "quantization_level": "Q4_K_M",
        },
        "model_info": { "general.architecture": "llama", "llama.context_length": 8192, "context_length": 8192 },
    });
    if let Some(alias) = &resolved {
        response["waypoint_alias"] = json!(true);
        response["waypoint_target"] = json!(alias.target);
        if let Some(provider) = alias.provider {
            response["waypoint_provider"] = json!(provider.as_str());
        }
    }
    Json(response).into_response()
}

/// RFC 3339 UTC, which is what `created_at` is on this surface.
pub(crate) fn iso_now() -> String {
    chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true)
}

/// The streaming headers, set on every NDJSON response.
pub(crate) fn ndjson_headers(response: &mut Response) {
    for (name, value) in wire::streaming_headers(wp_proto::Protocol::Ollama) {
        super::common::set_header(response, name, value);
    }
}

#[cfg(test)]
mod tests;
