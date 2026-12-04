//! `/config` and `/v1/config` — one caller's per-provider endpoint and header overrides.
//!
//! Ported from `apps/api/src/routes/provider-config.ts`. One set of handlers, two guards:
//! the dashboard reaches it with a JWT, a gateway key reaches it through
//! [`ConfigAuth`](super::common::ConfigAuth) which additionally demands the key's
//! `configManage` flag. The flag decides *whether a key may ask*; `providers.manage`
//! (checked here) decides *whether its owner may*.
//!
//! ## What the override is for
//!
//! Pointing one provider at a different host (a proxy, a regional endpoint, a self-hosted
//! OpenAI-compatible gateway) and adding headers the upstream needs, **for this caller only**.
//! Repointing sends every request for that provider somewhere else, which is why:
//!
//! - `endpoint` must be an absolute `http(s)` URL — a typo here is a silent redirect of a
//!   whole provider's traffic;
//! - an **omitted** field leaves the stored value alone (`null` clears it), so a form that
//!   only edits headers cannot wipe the endpoint;
//! - `providers.manage` is deliberately **not** in the permission catalog. It gates these
//!   routes and nothing else, and a permission nobody can grant is a permission nobody
//!   accidentally holds.

use std::sync::Arc;

use axum::extract::{Path, Request, State};
use axum::response::{IntoResponse, Response};
use serde_json::{json, Value};

use crate::state::AppState;

use super::common::{caller, json_body, ok, ok_empty, CallerError, ConfigAuth};
use super::seams::request_seams;

/// `providers.manage` is checked **by name**, not through [`wp_types::Permission`].
///
/// The permission catalog deliberately omits it (`AGENTS.md` §7): it gates these routes and
/// nothing else, so it is not offered in the role editor. A gate that read the enum would
/// have to add a permission nobody can grant, and a permission nobody can grant is one
/// nobody accidentally holds — which is a property worth keeping rather than a gap.
fn may_manage_providers(caller: &wp_types::Caller) -> bool {
    caller
        .permissions
        .iter()
        .any(|held| held == "providers.manage" || held == "*")
}

/// The refusal every route here uses when the caller lacks `providers.manage`.
fn forbidden() -> Response {
    CallerError::forbidden("You do not have permission to manage provider configuration.")
        .into_response()
}

/// `GET /config` and `GET /v1/config`.
pub async fn list(
    ConfigAuth: ConfigAuth,
    State(state): State<Arc<AppState>>,
    request: Request,
) -> Response {
    let seams = request_seams(&state, &request);
    let caller = match caller(&request) {
        Ok(caller) => caller,
        Err(err) => return err.into_response(),
    };
    if !may_manage_providers(&caller) {
        return forbidden();
    }
    ok(Value::Array(seams.configs.list(caller.user_id.clone()).await))
}

/// `GET /config/{provider}` and `GET /v1/config/{provider}`.
pub async fn find(
    ConfigAuth: ConfigAuth,
    State(state): State<Arc<AppState>>,
    Path(provider): Path<String>,
    request: Request,
) -> Response {
    let seams = request_seams(&state, &request);
    let caller = match caller(&request) {
        Ok(caller) => caller,
        Err(err) => return err.into_response(),
    };
    if !may_manage_providers(&caller) {
        return forbidden();
    }
    // `null` rather than a 404: "this provider is not overridden" is a normal answer and the
    // form needs to render it.
    ok(seams
        .configs
        .find(caller.user_id.clone(), provider)
        .await
        .unwrap_or(Value::Null))
}

/// `PUT /config/{provider}` and `PUT /v1/config/{provider}`.
pub async fn upsert(
    ConfigAuth: ConfigAuth,
    State(state): State<Arc<AppState>>,
    Path(provider): Path<String>,
    request: Request,
) -> Response {
    let seams = request_seams(&state, &request);
    let caller = match caller(&request) {
        Ok(caller) => caller,
        Err(err) => return err.into_response(),
    };
    if !may_manage_providers(&caller) {
        return forbidden();
    }
    let limit = state.max_body_bytes() as usize;
    let body = match json_body(request, limit).await {
        Ok(body) => body,
        Err(err) => return err.into_response(),
    };
    if !body.is_object() {
        return CallerError::bad_request("INVALID_BODY", "Send an object with the fields to change.")
            .into_response();
    }
    if let Some(endpoint) = body.get("endpoint").filter(|value| !value.is_null()) {
        let Some(url) = endpoint.as_str() else {
            return CallerError::bad_request("INVALID_ENDPOINT", "Endpoint must be a URL.").into_response();
        };
        if !is_absolute_http(url) {
            return CallerError::bad_request(
                "INVALID_ENDPOINT",
                "Endpoint must be an absolute http or https URL.",
            )
            .into_response();
        }
    }
    if let Some(headers) = body.get("customHeaders").filter(|value| !value.is_null()) {
        if !headers.is_object() || headers.as_object().is_some_and(|map| map.values().any(|value| !value.is_string())) {
            return CallerError::bad_request(
                "INVALID_HEADERS",
                "customHeaders must be an object of strings.",
            )
            .into_response();
        }
    }
    match seams
        .configs
        .upsert(caller.user_id.clone(), provider, body)
        .await
    {
        Some(stored) => ok(stored),
        None => CallerError::unavailable("DATABASE_UNAVAILABLE", "The override could not be saved.")
            .into_response(),
    }
}

/// `DELETE /config/{provider}` and `DELETE /v1/config/{provider}`.
pub async fn delete(
    ConfigAuth: ConfigAuth,
    State(state): State<Arc<AppState>>,
    Path(provider): Path<String>,
    request: Request,
) -> Response {
    let seams = request_seams(&state, &request);
    let caller = match caller(&request) {
        Ok(caller) => caller,
        Err(err) => return err.into_response(),
    };
    if !may_manage_providers(&caller) {
        return forbidden();
    }
    seams.configs.delete(caller.user_id.clone(), provider).await;
    // Deleting an override that is not there is not an error: the caller wanted it gone.
    ok_empty()
}

/// Is `value` an absolute `http(s)` URL with a host?
///
/// Deliberately structural and dependency-free: the URL crate is not in this crate's
/// dependency set, and the two things that matter here (a scheme and a host) are the two a
/// typo breaks.
fn is_absolute_http(value: &str) -> bool {
    let lower = value.to_ascii_lowercase();
    let rest = if let Some(rest) = lower.strip_prefix("https://") {
        rest
    } else if let Some(rest) = lower.strip_prefix("http://") {
        rest
    } else {
        return false;
    };
    let host = rest.split(['/', '?', '#']).next().unwrap_or_default();
    !host.is_empty() && !host.starts_with(':')
}

/// The documented body shape, for the dashboard's own client.
pub fn body_schema() -> Value {
    json!({
        "endpoint": "string|null",
        "customHeaders": "object<string,string>|null",
        "active": "boolean",
    })
}

#[cfg(test)]
mod tests;
