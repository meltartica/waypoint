//! `POST /auth/refresh`, `POST /auth/logout`, `GET /auth/me`.
//!
//! Refresh re-reads the user and the session: a deleted user would otherwise mint valid
//! sessions for a week, and a revoked session must not renew (or "Revoke" only hides a row
//! until the browser refreshes). A refresh token with **no** session claim keeps working — it
//! predates session records, so refusing would be a bug.

use std::sync::Arc;

use axum::extract::{Request, State};
use axum::response::{IntoResponse, Response};
use serde_json::{json, Value};
use wp_auth::RefreshClaims;

use crate::state::AppState;

use crate::routes::public::common::{
    caller, json_body, ok, CallerError, DashboardAuth, RequestCancellation, SessionClaim,
};
use crate::routes::public::seams::request_seams;
use crate::routes::public::auth::tokens::{mint, token_json};

/// `POST /auth/refresh`.
pub async fn refresh(State(state): State<Arc<AppState>>, request: Request) -> Response {
    let seams = request_seams(&state, &request);
    let limit = state.max_body_bytes() as usize;
    let body = match json_body(request, limit).await {
        Ok(body) => body,
        Err(err) => return err.into_response(),
    };
    let presented = body
        .get("refreshToken")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_owned();
    if presented.is_empty() {
        return CallerError::bad_request("VALIDATION_ERROR", "Send the refresh token.").into_response();
    }
    // A deleted user must not mint a valid session for a week: the row is re-read.
    let claims_user = wp_auth::jwt::verify(&state.auth.secret, &presented)
        .ok()
        .and_then(|payload| RefreshClaims::from_json(&payload).ok())
        .map(|claims| claims.user_id().to_owned());
    let Some(user_id) = claims_user else {
        return CallerError::new(401, "INVALID_TOKEN", "That refresh token is not usable.").into_response();
    };
    let user_exists = seams.users.find(user_id.clone()).await.is_some();
    let grant = match state
        .verifier(state.now_ms())
        .verify_refresh(&presented, user_exists)
        .await
    {
        Ok(grant) => grant,
        Err(error) => return CallerError::new(error.status(), error.code(), error.code()).into_response(),
    };
    match mint(&state, &grant.user_id, grant.session_id) {
        Some(tokens) => ok(token_json(&tokens)),
        None => CallerError::session_unavailable().into_response(),
    }
}

/// `POST /auth/logout` — revoke the session this request carries.
pub async fn logout(
    DashboardAuth: DashboardAuth,
    RequestCancellation(_cancellation): RequestCancellation,
    State(state): State<Arc<AppState>>,
    request: Request,
) -> Response {
    let seams = request_seams(&state, &request);
    let caller = match caller(&request) {
        Ok(caller) => caller,
        Err(err) => return err.into_response(),
    };
    let session = request.extensions().get::<SessionClaim>().cloned();
    let Some(session) = session else {
        // A token with no session claim predates session records, so there is nothing to
        // revoke — and refusing would sign nobody out.
        return ok(json!({ "signedOut": true }));
    };
    let revoked = seams.sessions.revoke(caller.user_id.clone(), session.0).await;
    ok(json!({ "signedOut": true, "revoked": revoked }))
}

/// `GET /auth/me` — who holds this token.
pub async fn me(
    DashboardAuth: DashboardAuth,
    State(state): State<Arc<AppState>>,
    request: Request,
) -> Response {
    let seams = request_seams(&state, &request);
    let caller = match caller(&request) {
        Ok(caller) => caller,
        Err(err) => return err.into_response(),
    };
    let grant = crate::middleware::auth::resolve_grants(&state, &caller.user_id).await;
    match seams.users.find(caller.user_id.clone()).await {
        Some(user) => ok(json!({
            "id": user.id,
            "email": user.email,
            "name": user.name,
            "role": grant.role,
            "permissions": caller.permissions,
            "tenantId": caller.tenant_id,
        })),
        None => CallerError::not_found("User not found.").into_response(),
    }
}

impl CallerError {
    /// 500: a bug, with no values.
    #[allow(dead_code)] // documented for the session path; no caller needs it today
    fn internal_unavailable() -> Self {
        Self::new(500, "INTERNAL_ERROR", "The session could not be issued.")
    }
}
