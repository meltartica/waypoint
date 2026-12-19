//! `/v1/gateway-keys` — key CRUD, rotation, the grace window, usage.
//!
//! Ported from `apps/api/src/routes/gateway-keys.ts`. These routes are **JWT-only** even
//! though they live under `/v1`: a gateway key that could rotate keys would make revocation
//! meaningless, so managing a key is a dashboard action.
//!
//! ## Invariant 10: `/usage` is declared before `/{id}`
//!
//! `AGENTS.md` §11 trap 13: with a first-match router, `/v1/gateway-keys/usage` declared after
//! `/{id}` is read as an id named "usage" and answers a 404 that looks like a missing row —
//! the most expensive kind of wrong answer, because it sends an operator looking for a bug in
//! their data. axum's trie prefers a literal segment regardless of declaration order, so the
//! trap cannot recur here; [`mod`]'s mount still declares the literal first, and the test
//! below asserts the behaviour rather than the ordering, because the ordering is not what
//! protects it.
//!
//! ## The secret is shown exactly once
//!
//! `POST` and `POST /{id}/rotate` return the full key; nothing else ever does, and no
//! response ever returns `keyHash`. The digest is what the guard looks up, and handing it back
//! would turn a one-time display into a permanent credential.
//!
//! ## Rotation accepts exactly one previous generation
//!
//! The new digest becomes current and the outgoing one becomes `previous` with an absolute
//! expiry, in one statement. `revoke` clears the digest **as well as** the expiry: an accepted
//! credential with no expiry never stops being accepted.

use std::sync::Arc;

use axum::extract::{Path, Request, State};
use axum::response::{IntoResponse, Response};

use serde_json::{json, Value};
use wp_types::Permission;

use crate::state::AppState;

pub mod rotation;

/// A fresh key: the secret, its display prefix and its digest.
///
/// The digest is SHA-256 hex, which is what `gateway_keys.key_hash` stores and what the guard
/// hashes a presented key to, so the two cannot disagree about the algorithm.
pub(crate) fn generate_key() -> (String, String, String) {
    let random = uuid::Uuid::new_v4().simple().to_string() + &uuid::Uuid::new_v4().simple().to_string();
    let key = format!("sk_{random}");
    let prefix: String = key.chars().take(11).collect();
    let digest = crate::middleware::protocol_auth::key_digest(&key);
    (key, prefix, digest)
}

pub use rotation::{grace, rotate};

use super::common::{caller, json_body, ok, ok_empty, require, CallerError, DashboardAuth};
use super::seams::request_seams;
use rotation::validate_policy;

/// `GET /v1/gateway-keys/usage` — per-key totals for the keys page.
pub async fn usage(
    DashboardAuth: DashboardAuth,
    State(state): State<Arc<AppState>>,
    request: Request,
) -> Response {
    let seams = request_seams(&state, &request);
    let caller = match caller(&request) {
        Ok(caller) => caller,
        Err(err) => return err.into_response(),
    };
    if let Err(err) = require(&caller, Permission::UsageView) {
        return err.into_response();
    }
    let query = request.uri().query().unwrap_or_default().to_owned();
    let month = query
        .split('&')
        .find_map(|pair| pair.strip_prefix("month=").map(str::to_owned));
    let keys = seams.keys.list(caller.user_id.clone()).await;
    // The per-key spend aggregate is a reporting decision (`usage_aggregate` is a declared gap
    // in `wp-db`), so this answers the keys and the window rather than inventing a total.
    ok(json!({
        "month": month,
        "keys": keys
            .iter()
            .map(|key| json!({
                "id": key.get("id"),
                "name": key.get("name"),
                "keyPrefix": key.get("keyPrefix"),
                "active": key.get("active"),
                "lastUsedAt": key.get("lastUsedAt"),
            }))
            .collect::<Vec<_>>(),
        "scope": if caller.may(Permission::UsageViewAll) { "all" } else { "own" },
    }))
}

/// `GET /v1/gateway-keys`.
pub async fn list(
    DashboardAuth: DashboardAuth,
    State(state): State<Arc<AppState>>,
    request: Request,
) -> Response {
    let seams = request_seams(&state, &request);
    let caller = match caller(&request) {
        Ok(caller) => caller,
        Err(err) => return err.into_response(),
    };
    if let Err(err) = require(&caller, Permission::KeysView) {
        return err.into_response();
    }
    ok(Value::Array(seams.keys.list(caller.user_id.clone()).await))
}

/// `POST /v1/gateway-keys`.
pub async fn create(
    DashboardAuth: DashboardAuth,
    State(state): State<Arc<AppState>>,
    request: Request,
) -> Response {
    let seams = request_seams(&state, &request);
    let caller = match caller(&request) {
        Ok(caller) => caller,
        Err(err) => return err.into_response(),
    };
    if let Err(err) = require(&caller, Permission::KeysManage) {
        return err.into_response();
    }
    let limit = state.max_body_bytes() as usize;
    let body = match json_body(request, limit).await {
        Ok(body) => body,
        Err(err) => return err.into_response(),
    };
    let Some(name) = body.get("name").and_then(Value::as_str).map(str::trim) else {
        return CallerError::bad_request("VALIDATION_ERROR", "Give the key a name.").into_response();
    };
    if name.is_empty() || name.len() > 100 {
        return CallerError::bad_request("VALIDATION_ERROR", "Use a name of 1 to 100 characters.")
            .into_response();
    }
    if let Some(error) = validate_policy(&body) {
        return error.into_response();
    }
    let (key, prefix, digest) = generate_key();
    let row = json!({
        "name": name,
        "keyPrefix": prefix,
        "keyHash": digest,
        "active": body.get("active").and_then(Value::as_bool).unwrap_or(true),
        "allowedModels": body.get("allowedModels").cloned().unwrap_or_else(|| json!("all")),
        "maxSessions": body.get("maxSessions").and_then(Value::as_i64).unwrap_or(0),
        "rateLimits": body.get("rateLimits").cloned().unwrap_or(Value::Null),
        "schedule": body.get("schedule").cloned().unwrap_or(Value::Null),
        "noLog": body.get("noLog").and_then(Value::as_bool).unwrap_or(false),
        "mcpDefault": body.get("mcpDefault").and_then(Value::as_bool).unwrap_or(false),
        "autoResolve": body.get("autoResolve").and_then(Value::as_bool).unwrap_or(false),
        "configManage": body.get("configManage").and_then(Value::as_bool).unwrap_or(false),
        "allowedConnections": body.get("allowedConnections").cloned().unwrap_or_else(|| json!("all")),
        "budget": body.get("budget").cloned().unwrap_or(Value::Null),
        "expiresAt": body.get("expiresAt").cloned().unwrap_or(Value::Null),
    });
    let Some(stored) = seams.keys.create(caller.user_id.clone(), row).await else {
        return CallerError::unavailable("DATABASE_UNAVAILABLE", "The key could not be stored.")
            .into_response();
    };
    let mut payload = stored;
    // The one time the secret is ever returned.
    payload["key"] = json!(key);
    ok(payload)
}

/// `PATCH /v1/gateway-keys/{id}`.
pub async fn update(
    DashboardAuth: DashboardAuth,
    State(state): State<Arc<AppState>>,
    Path(id): Path<String>,
    request: Request,
) -> Response {
    let seams = request_seams(&state, &request);
    let caller = match caller(&request) {
        Ok(caller) => caller,
        Err(err) => return err.into_response(),
    };
    if let Err(err) = require(&caller, Permission::KeysManage) {
        return err.into_response();
    }
    let limit = state.max_body_bytes() as usize;
    let body = match json_body(request, limit).await {
        Ok(body) => body,
        Err(err) => return err.into_response(),
    };
    if let Some(error) = validate_policy(&body) {
        return error.into_response();
    }
    match seams.keys.update(caller.user_id.clone(), id, body).await {
        Some(stored) => {
            state.admin.budgets.invalidate().await;
            ok(stored)
        }
        None => CallerError::not_found("Key not found").into_response(),
    }
}

/// `DELETE /v1/gateway-keys/{id}`.
pub async fn delete(
    DashboardAuth: DashboardAuth,
    State(state): State<Arc<AppState>>,
    Path(id): Path<String>,
    request: Request,
) -> Response {
    let seams = request_seams(&state, &request);
    let caller = match caller(&request) {
        Ok(caller) => caller,
        Err(err) => return err.into_response(),
    };
    if let Err(err) = require(&caller, Permission::KeysManage) {
        return err.into_response();
    }
    if seams.keys.delete(caller.user_id.clone(), id).await {
        ok_empty()
    } else {
        CallerError::not_found("Key not found").into_response()
    }
}

