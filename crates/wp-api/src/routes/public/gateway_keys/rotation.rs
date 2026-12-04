//! Rotation, the grace window, and the two policy rules a key editor can break.
//!
//! ## Exactly one previous generation, with an ABSOLUTE expiry
//!
//! Two overlapping windows make "which key is still valid" a question with several answers.
//! Revoking the outgoing digest clears the **hash** as well as the expiry, because an accepted
//! credential with no expiry never stops being accepted (`AGENTS.md` §9).
//!
//! ## The secret is shown exactly once
//!
//! The new key comes back from the rotation that minted it and from nothing else. The digest is
//! what the guard looks up, so returning it would turn a one-time display into a permanent
//! credential.

use std::sync::Arc;

use axum::extract::{Path, Request, State};
use axum::response::{IntoResponse, Response};
use serde_json::{json, Value};
use wp_types::Permission;

use crate::state::AppState;

use super::generate_key;
use crate::routes::public::common::{caller, json_body, ok, require, CallerError, DashboardAuth};
use crate::routes::public::seams::request_seams;

/// The longest grace window an operator may ask for, in hours (30 days).
const MAX_GRACE_HOURS: f64 = 720.0;

/// `POST /v1/gateway-keys/{id}/rotate`.
pub async fn rotate(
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
    let requested = match grace_hours(&body, "graceHours") {
        Ok(hours) => hours,
        Err(error) => return error.into_response(),
    };
    let grace_ms = (requested * 3_600_000.0).round() as i64;
    let (key, prefix, digest) = generate_key();
    let next = json!({ "keyPrefix": prefix, "keyHash": digest });
    match seams.keys.rotate(caller.user_id.clone(), id, next, grace_ms).await {
        Some(stored) => {
            let mut payload = stored;
            payload["key"] = json!(key);
            payload["graceHours"] = json!(requested);
            ok(payload)
        }
        None => CallerError::not_found("Key not found").into_response(),
    }
}

/// `POST /v1/gateway-keys/{id}/grace` — move or clear the outgoing key's window.
pub async fn grace(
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
    let expires_at = if body.get("revoke").and_then(Value::as_bool) == Some(true) {
        None
    } else {
        let hours = match grace_hours(&body, "hours") {
            Ok(hours) => hours,
            Err(error) => return error.into_response(),
        };
        let when = chrono::Utc::now() + chrono::Duration::milliseconds((hours * 3_600_000.0) as i64);
        Some(when.to_rfc3339_opts(chrono::SecondsFormat::Millis, true))
    };
    match seams
        .keys
        .grace(caller.user_id.clone(), id, expires_at.clone())
        .await
    {
        Some(stored) => {
            let mut payload = stored;
            payload["previousKeyExpiresAt"] = json!(expires_at);
            ok(payload)
        }
        None => CallerError::not_found("Key not found").into_response(),
    }
}

/// The requested window in hours, defaulting to 24 and refusing a nonsense value.
fn grace_hours(body: &Value, field: &str) -> Result<f64, CallerError> {
    let hours = body.get(field).and_then(Value::as_f64).unwrap_or(24.0);
    if !hours.is_finite() || hours <= 0.0 || hours > MAX_GRACE_HOURS {
        return Err(CallerError::bad_request(
            "INVALID_GRACE",
            format!("{field} must be between 0 and {MAX_GRACE_HOURS}."),
        ));
    }
    Ok(hours)
}

/// Validate the policy fields a create or a patch may carry.
///
/// `maxSessions` is the one with a trap: `0` means unlimited and a negative is malformed — both
/// are read as unlimited by the guard rather than locking the key out, so a negative is refused
/// here where an operator can see why. A budget of `0` has two plausible readings, so it is
/// refused too.
pub fn validate_policy(body: &Value) -> Option<CallerError> {
    if let Some(sessions) = body.get("maxSessions").and_then(Value::as_i64) {
        if sessions < 0 {
            return Some(CallerError::bad_request(
                "VALIDATION_ERROR",
                "maxSessions cannot be negative; use 0 for unlimited.",
            ));
        }
    }
    if let Some(budget) = body.get("budget").filter(|budget| !budget.is_null()) {
        let limit = budget.get("limitUsd").and_then(Value::as_f64).unwrap_or(0.0);
        if limit <= 0.0 || limit > 1_000_000.0 {
            return Some(CallerError::bad_request(
                "INVALID_BUDGET",
                "budget.limitUsd must be greater than 0 and at most 1000000.",
            ));
        }
    }
    None
}
