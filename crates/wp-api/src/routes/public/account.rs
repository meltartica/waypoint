//! `/account` — a person acting on their **own** row. JWT, and **no permission gate**.
//!
//! Ported from `apps/api/src/routes/account.ts`. `AGENTS.md` §4 gives this prefix no
//! permission on purpose: a viewer must be able to change their own password, so a gate here
//! would lock the least privileged role out of the only page it needs.
//!
//! ## Every route acts on the token's own user
//!
//! None of them accepts a user id from the path or the body. That is not a style choice: an
//! id in a request is an id an attacker chooses, and the session list is the one place where
//! "which row is me" has to come from the credential.
//!
//! ## The two traps this surface owns
//!
//! - **`hasPassword` comes from the hash prefix, never from null-ness.** An SSO account
//!   carries `sso:<random>` in a NOT NULL column, so "there is a hash" is true for exactly
//!   the accounts with no password.
//! - **Revoking a session is `updateMany({id, userId, revokedAt: null})`'s shape.** The id
//!   travels as a JWT claim, so a plain update would let anyone holding an id revoke
//!   somebody else's session. Not-found, not-yours and already-revoked all answer the same
//!   404.
//!
//! ## A password change does not revoke sessions
//!
//! `wp_auth::password::PASSWORD_CHANGE_REVOKES_SESSIONS` is `false`, and it is asserted here
//! so a future change to that constant fails a test that names the decision.

use std::sync::Arc;

use axum::extract::{Path, Request, State};
use axum::response::{IntoResponse, Response};
use serde_json::{json, Value};
use wp_auth::password::{hash_password, is_local_password_hash, verify_password, PasswordVerdict};

use crate::state::AppState;

pub mod two_factor;

pub use two_factor::{two_factor_disable, two_factor_enable, two_factor_setup};

use super::common::{caller, json_body, ok, CallerError, DashboardAuth, SessionClaim};
use super::seams::{request_seams, SessionView};

/// How many session rows the page shows.
const SESSION_PAGE_SIZE: i64 = 50;

/// `GET /account`.
pub async fn profile(
    DashboardAuth: DashboardAuth,
    State(state): State<Arc<AppState>>,
    request: Request,
) -> Response {
    let seams = request_seams(&state, &request);
    let caller = match caller(&request) {
        Ok(caller) => caller,
        Err(err) => return err.into_response(),
    };
    let Some(user) = seams.users.find(caller.user_id.clone()).await else {
        return CallerError::not_found("User not found.").into_response();
    };
    ok(json!({
        "id": user.id,
        "email": user.email,
        "name": user.name,
        "role": user.role,
        "createdAt": user.created_at,
        "twoFactorEnabled": user.two_factor_enabled,
        // From the hash prefix: an SSO account's `sso:<random>` is not a password.
        "hasPassword": is_local_password_hash(&user.password_hash),
        "twoFactorBackupCodesLeft": user.two_factor_backup_codes.len(),
        "twoFactorHasSecret": user.two_factor_has_secret,
    }))
}

/// `PATCH /account`.
pub async fn update_profile(
    DashboardAuth: DashboardAuth,
    State(state): State<Arc<AppState>>,
    request: Request,
) -> Response {
    let seams = request_seams(&state, &request);
    let caller = match caller(&request) {
        Ok(caller) => caller,
        Err(err) => return err.into_response(),
    };
    let limit = state.max_body_bytes() as usize;
    let body = match json_body(request, limit).await {
        Ok(body) => body,
        Err(err) => return err.into_response(),
    };
    let name = body.get("name").and_then(Value::as_str).map(str::trim).map(str::to_owned);
    let email = body.get("email").and_then(Value::as_str).map(str::trim).map(str::to_owned);
    if name.is_none() && email.is_none() {
        return CallerError::bad_request("VALIDATION_ERROR", "Nothing to update.").into_response();
    }
    if name.as_ref().is_some_and(|name| name.is_empty() || name.len() > 64) {
        return CallerError::bad_request("VALIDATION_ERROR", "Enter a name of 1 to 64 characters.").into_response();
    }
    if email.as_ref().is_some_and(|email| !email.contains('@') || email.len() > 320) {
        return CallerError::bad_request("VALIDATION_ERROR", "Enter a valid email address.").into_response();
    }
    match seams.users.update_profile(caller.user_id.clone(), name, email).await {
        Ok(()) => {}
        Err(error) if error == "EMAIL_TAKEN" => {
            return CallerError::conflict(
                "EMAIL_TAKEN",
                "That email address is already in use.",
            )
            .into_response()
        }
        Err(error) => return CallerError::bad_request("UPDATE_FAILED", error).into_response(),
    }
    match seams.users.find(caller.user_id.clone()).await {
        Some(user) => ok(json!({
            "id": user.id,
            "email": user.email,
            "name": user.name,
            "createdAt": user.created_at,
        })),
        None => CallerError::not_found("User not found.").into_response(),
    }
}

/// `POST /account/password`.
pub async fn password(
    DashboardAuth: DashboardAuth,
    State(state): State<Arc<AppState>>,
    request: Request,
) -> Response {
    let seams = request_seams(&state, &request);
    let caller = match caller(&request) {
        Ok(caller) => caller,
        Err(err) => return err.into_response(),
    };
    let limit = state.max_body_bytes() as usize;
    let body = match json_body(request, limit).await {
        Ok(body) => body,
        Err(err) => return err.into_response(),
    };
    let current = body.get("currentPassword").and_then(Value::as_str).unwrap_or_default();
    let next = body.get("newPassword").and_then(Value::as_str).unwrap_or_default();
    if current.is_empty() || next.len() < 8 || next.len() > 128 {
        return CallerError::bad_request(
            "VALIDATION_ERROR",
            "Enter your current password and a new one of 8 to 128 characters.",
        )
        .into_response();
    }
    let Some(user) = seams.users.find(caller.user_id.clone()).await else {
        return CallerError::not_found("User not found.").into_response();
    };
    if !is_local_password_hash(&user.password_hash) {
        // Refuse rather than add a second, unmanaged way into an SSO account.
        return CallerError::bad_request(
            "PASSWORD_NOT_SET",
            "This account signs in through single sign-on and has no password to change.",
        )
        .into_response();
    }
    if verify_password(&user.password_hash, current) != PasswordVerdict::Valid {
        return CallerError::bad_request(
            "PASSWORD_INCORRECT",
            "That current password is not correct.",
        )
        .into_response();
    }
    let hash = match hash_password(next) {
        Ok(hash) => hash,
        Err(err) => return CallerError::new(crate::error::gateway_status(&err), err.code(), err.to_string()).into_response(),
    };
    if !seams.users.set_password(caller.user_id.clone(), hash).await {
        return CallerError::unavailable("DATABASE_UNAVAILABLE", "The password could not be saved.")
            .into_response();
    }
    ok(json!({ "updated": true }))
}

/// `GET /account/sessions`.
pub async fn sessions(
    DashboardAuth: DashboardAuth,
    State(state): State<Arc<AppState>>,
    request: Request,
) -> Response {
    let seams = request_seams(&state, &request);
    let caller = match caller(&request) {
        Ok(caller) => caller,
        Err(err) => return err.into_response(),
    };
    let current = request.extensions().get::<SessionClaim>().cloned().map(|claim| claim.0);
    let rows = seams.sessions.list(caller.user_id.clone(), SESSION_PAGE_SIZE).await;
    let tracked = current
        .as_ref()
        .is_some_and(|id| rows.iter().any(|row| &row.id == id));
    ok(json!({
        "sessions": rows.iter().map(|row| session_json(row, current.as_deref())).collect::<Vec<_>>(),
        "currentSessionId": current,
        "limit": SESSION_PAGE_SIZE,
        // A token whose row has already been swept is still usable until it expires; saying
        // so is more honest than an empty list with no explanation.
        "currentIsTracked": tracked,
    }))
}

/// One session row, as the page renders it.
fn session_json(row: &SessionView, current: Option<&str>) -> Value {
    json!({
        "id": row.id,
        "userAgent": row.user_agent,
        "ip": row.ip,
        "createdAt": row.created_at,
        "lastUsedAt": row.last_used_at,
        "current": current.is_some_and(|id| id == row.id),
        "revoked": row.revoked_at.is_some(),
        "revokedAt": row.revoked_at,
    })
}

/// `DELETE /account/sessions/{id}`.
pub async fn revoke_session(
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
    if !seams.sessions.revoke(caller.user_id.clone(), id.clone()).await {
        // Not-found, not-yours and already-revoked answer the same: a 403 would confirm the
        // row exists.
        return CallerError::new(
            404,
            "SESSION_NOT_FOUND",
            "That session was not found. It may already be revoked.",
        )
        .into_response();
    }
    ok(json!({ "revoked": id }))
}

/// `DELETE /account/sessions` — everything except the caller's own row.
pub async fn revoke_sessions(
    DashboardAuth: DashboardAuth,
    State(state): State<Arc<AppState>>,
    request: Request,
) -> Response {
    let seams = request_seams(&state, &request);
    let caller = match caller(&request) {
        Ok(caller) => caller,
        Err(err) => return err.into_response(),
    };
    let keep = request.extensions().get::<SessionClaim>().cloned().map(|claim| claim.0);
    let revoked = seams.sessions.revoke_all_except(caller.user_id.clone(), keep).await;
    ok(json!({ "revoked": revoked }))
}

#[cfg(test)]
mod tests;
