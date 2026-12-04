//! The loopback callback server: the one thing that must exist on `:1455`.
//!
//! ## Why this cannot be a route inside `wp-api`
//!
//! OpenAI's Codex OAuth client has exactly one registered redirect URI,
//! `http://localhost:1455/auth/callback`. The authorize endpoint *accepts* any `redirect_uri`
//! and then completes only at the registered one — a misleading acceptance that cost the
//! TypeScript port a day (`AGENTS.md` §11 trap 28). So the gateway has to **be** that address,
//! which means owning a port. `wp-api` is replicable and must not publish one; a listener with a
//! single job gets its own binary instead, exactly as the compose stack separates it.
//!
//! What differs from the TypeScript: the pending sign-ins live in the database
//! ([`crate::pending`]), so this listener holds **no** state. It can restart mid-flow, and the
//! replica that started a sign-in need not be the one that receives the callback.
//!
//! ## What the browser sees
//!
//! A small HTML page and nothing else. It never renders the code, the state value or the
//! provider's error text as markup — the error goes through [`escape`] — because the query
//! string of a redirect is attacker-controllable in the general case (a provider error
//! parameter is echoed back), and a reflected `</p><script>` on `localhost:1455` would be a
//! same-origin script against anything else that port serves.

use std::sync::Arc;

use axum::extract::{Query, State};
use axum::response::{Html, IntoResponse, Response};
use axum::routing::get;
use axum::{Json, Router};
use serde::Deserialize;
use serde_json::json;

use crate::pending::{SignInStore, SIGN_IN_TTL_MS};

/// The path OpenAI registered, assembled from the port so it cannot drift.
pub fn callback_path() -> &'static str {
    "/auth/callback"
}

/// The redirect URI for `port`.
pub fn redirect_uri(port: u16) -> String {
    format!("http://localhost:{port}{}", callback_path())
}

/// The default port. Not configurable at runtime in the TypeScript, and not here either: a
/// different port is a different registered callback, which would not complete.
pub const DEFAULT_PORT: u16 = 1455;

/// The environment variable that moves the listener, for a test or a second install.
pub const PORT_ENV: &str = "CODEX_OAUTH_PORT";

/// What the callback carried.
#[derive(Debug, Deserialize)]
pub struct Callback {
    /// The authorization code, when the sign-in succeeded.
    code: Option<String>,
    /// The `state` this sign-in was started with. Required.
    state: Option<String>,
    /// The provider's refusal code.
    error: Option<String>,
    /// The provider's refusal description.
    error_description: Option<String>,
}

/// The listener's state: just the store and a clock reading.
#[derive(Clone)]
pub struct CallbackState {
    store: Arc<dyn SignInStore>,
    /// Milliseconds since the epoch, injected so a test can move time instead of sleeping.
    now_ms: Arc<dyn Fn() -> i64 + Send + Sync>,
}

impl CallbackState {
    /// Build it from a store, reading the clock from the system.
    pub fn new<S: SignInStore + Send + Sync + 'static>(store: S) -> Self {
        Self {
            store: Arc::new(store),
            now_ms: Arc::new(|| chrono::Utc::now().timestamp_millis()),
        }
    }

    /// Build it with a fixed clock, for a test.
    pub fn with_clock(
        store: Arc<dyn SignInStore>,
        now_ms: Arc<dyn Fn() -> i64 + Send + Sync>,
    ) -> Self {
        Self { store, now_ms }
    }
}

/// The listener's routes.
pub fn router(state: CallbackState) -> Router {
    Router::new()
        .route("/health", get(health))
        .route(callback_path(), get(callback))
        .with_state(state)
}

/// A liveness answer the compose healthcheck can read.
async fn health() -> Json<serde_json::Value> {
    Json(json!({ "ok": true, "role": "oauth" }))
}

/// The redirect target: claim the sign-in and tell the operator to go back.
async fn callback(State(state): State<CallbackState>, Query(query): Query<Callback>) -> Response {
    let now = (state.now_ms)();
    let Some(state_value) = query.state.filter(|value| !value.is_empty()) else {
        return page(400, "That sign-in did not carry a state value.", "Close this tab and start again from the dashboard.");
    };
    if let Some(error) = query.error.as_deref().filter(|value| !value.is_empty()) {
        // The description is the provider's own text; it is shown escaped and never as markup.
        let detail = query
            .error_description
            .filter(|value| !value.is_empty())
            .unwrap_or_else(|| error.to_owned());
        state.store.fail(&state_value, error, now).await;
        return page(400, "The provider refused the sign-in.", &detail);
    }
    let Some(code) = query.code.filter(|value| !value.is_empty()) else {
        return page(400, "That sign-in carried neither a code nor an error.", "Close this tab and start again from the dashboard.");
    };
    match state.store.claim(&state_value, &code, now).await {
        Some(_claimed) => page(
            200,
            "Signed in.",
            &format!(
                "You can close this tab. The dashboard finishes the sign-in within \
                 {} seconds.",
                SIGN_IN_TTL_MS / 1000 / 6
            ),
        ),
        // A second delivery of the same callback, or a state this listener never issued. Both
        // are answered the same way on purpose: the difference is not the browser's business,
        // and a distinct message would let anyone with the port probe for issued states.
        None => page(
            400,
            "That sign-in link is no longer valid.",
            "It may have expired, or already been used. Start again from the dashboard.",
        ),
    }
}

/// A tiny page, with the provider's text escaped.
fn page(status: u16, title: &str, detail: &str) -> Response {
    let body = format!(
        "<!doctype html><html lang=\"en\"><head><meta charset=\"utf-8\">\
         <title>{title_escaped}</title><style>\
         body{{font:16px/1.5 system-ui,sans-serif;margin:3rem auto;max-width:34rem;padding:0 1rem;\
         color:#111;background:#fff}}h1{{font-size:1.25rem}}p{{color:#555}}\
         @media (prefers-color-scheme:dark){{body{{color:#eee;background:#111}}p{{color:#aaa}}}}\
         </style></head><body><h1>{title_escaped}</h1><p>{detail_escaped}</p></body></html>",
        title_escaped = escape(title),
        detail_escaped = escape(detail),
    );
    let code = axum::http::StatusCode::from_u16(status)
        .unwrap_or(axum::http::StatusCode::INTERNAL_SERVER_ERROR);
    (code, Html(body)).into_response()
}

/// Escape the five characters that end a text node or an attribute.
///
/// Written out rather than pulled from a crate: this is the whole escaping surface, and a
/// dependency that grows with a template engine is more surface than four `replace` calls.
fn escape(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    for ch in text.chars() {
        match ch {
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            '&' => out.push_str("&amp;"),
            '"' => out.push_str("&quot;"),
            '\'' => out.push_str("&#39;"),
            other => out.push(other),
        }
    }
    out
}

#[cfg(test)]
mod tests;
