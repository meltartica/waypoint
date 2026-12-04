//! `POST /account/2fa/*` — the second factor, which is where the two traps live.
//!
//! - **Setup mints a secret without enabling it**, and is the only response that ever returns
//!   it (plus the `otpauth://` URL). Re-running setup overwrites the secret and leaves
//!   `twoFactorEnabled` alone: a half-finished setup must not switch the factor off for an
//!   account that already relies on it.
//! - **Disable requires a code or a recovery code and clears secret + codes**, because a
//!   disabled account holding a usable secret can be re-enabled by anyone who reads the column
//!   (`AGENTS.md` §7).

use std::sync::Arc;

use axum::extract::{Request, State};
use axum::response::{IntoResponse, Response};
use serde_json::{json, Value};
use wp_auth::totp::{generate_secret, otpauth_url};
use wp_auth::two_factor::{begin_setup, disable, enable, DisableOutcome, EnableOutcome};

use crate::state::AppState;

use crate::routes::public::common::{caller, json_body, ok, CallerError, DashboardAuth};
use crate::routes::public::seams::request_seams;

/// `POST /account/2fa/setup` — mint a secret **without** enabling it.
pub async fn two_factor_setup(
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
    let secret = generate_secret(20);
    // Re-running setup overwrites the secret but leaves `enabled` alone: a half-finished
    // setup must not switch the factor off for an account that already relies on it.
    let update = begin_setup(user.two_factor_enabled, secret.clone());
    if !seams
        .users
        .set_two_factor(
            caller.user_id.clone(),
            update.enabled,
            Some(update.secret.clone()),
            Some(user.two_factor_backup_codes.clone()),
        )
        .await
    {
        return CallerError::unavailable("DATABASE_UNAVAILABLE", "The secret could not be stored.")
            .into_response();
    }
    ok(json!({
        "secret": update.secret,
        // The only response that ever returns the secret, and the only place the URL is built.
        "otpauthUrl": otpauth_url(&update.secret, &user.email, "Waypoint"),
    }))
}

/// `POST /account/2fa/enable` — requires a working code.
pub async fn two_factor_enable(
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
    let code = body.get("code").and_then(Value::as_str).unwrap_or_default().trim().to_owned();
    if code.len() < 6 {
        return CallerError::bad_request("VALIDATION_ERROR", "Enter the code from your authenticator app.")
            .into_response();
    }
    let Some(user) = seams.users.find(caller.user_id.clone()).await else {
        return CallerError::not_found("User not found.").into_response();
    };
    if !user.two_factor_has_secret {
        return CallerError::bad_request(
            "TWO_FACTOR_NOT_SET_UP",
            "Start the setup first, then enter a code.",
        )
        .into_response();
    }
    // The code must prove the secret that was scanned, or a mis-scan locks the user out of
    // the account they are configuring.
    let outcome = enable(user.two_factor_secret.as_deref(), &code, state.now_ms());
    match outcome {
        EnableOutcome::NoSecret => CallerError::bad_request(
            "TWO_FACTOR_NOT_SET_UP",
            "There is no secret stored for this account. Start the setup again.",
        )
        .into_response(),
        EnableOutcome::InvalidCode => CallerError::bad_request(
            "CODE_INVALID",
            "That code is not valid. Start the setup again if your authenticator app shows a different account.",
        )
        .into_response(),
        EnableOutcome::Enabled { codes } => {
            if !seams
                .users
                .set_two_factor(caller.user_id.clone(), true, None, Some(codes.clone()))
                .await
            {
                return CallerError::unavailable("DATABASE_UNAVAILABLE", "Two-factor could not be enabled.")
                    .into_response();
            }
            ok(json!({ "enabled": true, "backupCodes": codes }))
        }
    }
}

/// `POST /account/2fa/disable`.
pub async fn two_factor_disable(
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
    let code = body.get("code").and_then(Value::as_str).unwrap_or_default().trim().to_owned();
    if code.len() < 6 {
        return CallerError::bad_request("VALIDATION_ERROR", "Enter a code or a recovery code.")
            .into_response();
    }
    let Some(user) = seams.users.find(caller.user_id.clone()).await else {
        return CallerError::not_found("User not found.").into_response();
    };
    let stored: wp_db::JsonColumn<Vec<String>> =
        wp_db::JsonColumn::<Vec<String>>::value_of(user.two_factor_backup_codes.clone());
    match disable(user.two_factor_secret.as_deref(), &stored, &code, state.now_ms()) {
        DisableOutcome::NoSecret => CallerError::bad_request(
            "TWO_FACTOR_NOT_SET_UP",
            "Two-factor is not set up on this account.",
        )
        .into_response(),
        DisableOutcome::InvalidCode => {
            // With no readable secret, a recovery code is the only proof available.
            if wp_auth::two_factor::consume_backup_code(&user.two_factor_backup_codes, &code).is_some() {
                if seams
                    .users
                    .set_two_factor(caller.user_id.clone(), false, None, None)
                    .await
                {
                    return ok(json!({ "enabled": false }));
                }
                return CallerError::unavailable("DATABASE_UNAVAILABLE", "Two-factor could not be disabled.")
                    .into_response();
            }
            CallerError::bad_request(
                "CODE_INVALID",
                "That code is not valid. Check your authenticator app and try again.",
            )
            .into_response()
        }
        DisableOutcome::Disabled { .. } => {
            // Clearing must write SQL `NULL` for both columns, or a disabled account keeps a
            // usable secret that anyone who reads the column could re-enable.
            if !seams
                .users
                .set_two_factor(caller.user_id.clone(), false, None, None)
                .await
            {
                return CallerError::unavailable("DATABASE_UNAVAILABLE", "Two-factor could not be disabled.")
                    .into_response();
            }
            ok(json!({ "enabled": false }))
        }
    }
}

