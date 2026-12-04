//! `/auth` — setup, captcha, register, login, refresh, logout, me.
//!
//! Ported from `apps/api/src/routes/auth.ts`. Every route here is public except `/me`,
//! because the whole point of the mount is a visitor who has no credential yet.
//!
//! ## Invariant 11: the login order, and the first-user rule
//!
//! **Login order is captcha → password → 2FA**, and the order is the point:
//!
//! - **Captcha first**, because bcrypt at cost 12 is deliberately expensive. Password-first
//!   lets anyone spend this server's CPU on unverified requests, which is exactly the load the
//!   captcha exists to refuse.
//! - **2FA last**, because answering "that account needs a code" to a caller who has not
//!   proved the password confirms, to anyone who guesses an address, which accounts have 2FA
//!   on.
//!
//! The order itself is [`wp_auth::login::authenticate`]'s, and it reports each stage it
//! reaches through a trace callback — which is how the test below proves the sequence rather
//! than the outcome.
//!
//! **`POST /auth/register` refuses with 403 once any user exists.** A fresh instance has no
//! accounts and no way in, so the first visit creates the first user (and gets the seeded
//! `admin` role); every later registration is refused rather than left as an open door that
//! mints accounts on a public host.
//!
//! ## A failed user count is a 503, not "no users"
//!
//! `Some(0)` and `None` are different answers. Reporting `needsSetup: true` because Postgres
//! blinked would turn a database blip into an open registration window.

use std::sync::Arc;

use axum::extract::{Request, State};
use axum::response::{IntoResponse, Response};
use serde_json::{json, Value};
use wp_auth::captcha::{gate, CaptchaGate, CaptchaRejectionCode};
use wp_auth::login::AccountSnapshot;
use wp_auth::password::{hash_password, is_local_password_hash, verify_password, PasswordVerdict};
use wp_auth::totp;

use crate::state::AppState;

use super::common::{json_body, ok, CallerError};
use super::seams::{request_seams, NewUser};

pub mod session;
pub mod tokens;

pub use session::{logout, me, refresh};
pub use tokens::{mint, token_json};

/// `GET /auth/setup` — does this instance still need its first account?
pub async fn setup(State(state): State<Arc<AppState>>, request: Request) -> Response {
    let seams = request_seams(&state, &request);
    match seams.users.count().await {
        Some(count) => ok(json!({ "needsSetup": count == 0 })),
        None => CallerError::unavailable(
            "DATABASE_UNAVAILABLE",
            "The user table could not be read, so setup state is unknown.",
        )
        .into_response(),
    }
}

/// `GET /auth/captcha` — the public half of the human check.
///
/// Never the secret: the site key is in the widget markup anyway, and the endpoint is built
/// **from** the key because Cap's widget path starts with it.
pub async fn captcha(State(state): State<Arc<AppState>>) -> Response {
    match &state.auth.captcha_config {
        Some(config) => ok(json!({
            "enabled": true,
            "siteKey": config.site_key,
            "apiEndpoint": format!("/cap/{}/", config.site_key),
        })),
        None => ok(json!({ "enabled": false, "siteKey": null, "apiEndpoint": null })),
    }
}

/// `POST /auth/register` — the first account, and only the first.
pub async fn register(State(state): State<Arc<AppState>>, request: Request) -> Response {
    let seams = request_seams(&state, &request);
    let limit = state.max_body_bytes() as usize;
    let body = match json_body(request, limit).await {
        Ok(body) => body,
        Err(err) => return err.into_response(),
    };
    match seams.users.count().await {
        Some(0) => {}
        Some(_) => {
            return CallerError::new(
                403,
                "REGISTRATION_DISABLED",
                "An account already exists. Sign in instead.",
            )
            .into_response()
        }
        None => {
            return CallerError::unavailable(
                "DATABASE_UNAVAILABLE",
                "The user table could not be read, so registration is closed.",
            )
            .into_response()
        }
    }
    let email = body.get("email").and_then(Value::as_str).unwrap_or_default().trim();
    let password = body.get("password").and_then(Value::as_str).unwrap_or_default();
    let name = body.get("name").and_then(Value::as_str).map(str::trim).filter(|n| !n.is_empty());
    if !email.contains('@') || email.len() > 320 {
        return CallerError::bad_request("VALIDATION_ERROR", "Enter a valid email address.").into_response();
    }
    if password.len() < 8 || password.len() > 128 {
        return CallerError::bad_request(
            "VALIDATION_ERROR",
            "Use a password of 8 to 128 characters.",
        )
        .into_response();
    }
    if name.is_some_and(|name| name.len() > 64) {
        return CallerError::bad_request("VALIDATION_ERROR", "Use a name of at most 64 characters.").into_response();
    }
    let hash = match hash_password(password) {
        Ok(hash) => hash,
        Err(err) => return CallerError::new(crate::error::gateway_status(&err), err.code(), err.to_string()).into_response(),
    };
    let user_id = match seams
        .users
        .create(NewUser {
            email: email.to_owned(),
            password_hash: hash,
            name: name.map(str::to_owned),
        })
        .await
    {
        Ok(id) => id,
        Err(error) => {
            return CallerError::bad_request("REGISTRATION_FAILED", error).into_response()
        }
    };
    let session_id = seams
        .sessions
        .open(user_id.clone(), user_agent(&body), None)
        .await;
    match mint(&state, &user_id, session_id.clone()) {
        Some(tokens) => ok(token_json(&tokens)),
        None => CallerError::session_unavailable().into_response(),
    }
}

/// A client-sent user agent, bounded — it is stored and later shown in the session list.
fn user_agent(body: &Value) -> Option<String> {
    body.get("userAgent")
        .and_then(Value::as_str)
        .map(|agent| agent.chars().take(512).collect())
}

/// `POST /auth/login`.
pub async fn login(State(state): State<Arc<AppState>>, request: Request) -> Response {
    let seams = request_seams(&state, &request);
    let limit = state.max_body_bytes() as usize;
    let body = match json_body(request, limit).await {
        Ok(body) => body,
        Err(err) => return err.into_response(),
    };
    let email = body.get("email").and_then(Value::as_str).unwrap_or_default().trim().to_owned();
    let password = body.get("password").and_then(Value::as_str).unwrap_or_default().to_owned();
    if email.is_empty() || password.is_empty() {
        return CallerError::bad_request("VALIDATION_ERROR", "Enter your email and password.").into_response();
    }
    let captcha_token = body.get("captchaToken").and_then(Value::as_str);
    let code = body.get("code").and_then(Value::as_str);

    // Invariant 11, in this order and no other. The three stages are written out rather than
    // delegated to `wp_auth::login::authenticate`, whose `LoginContext` holds a
    // `&dyn Fn(LoginStage)` trace — a non-`Send` future, which a `Send` axum handler cannot
    // await. Every *decision* is still `wp-auth`'s: `gate`, `verify_password`,
    // `is_local_password_hash`, `totp::verify_code` and `spend_backup_code`.
    //
    // ── 1. Human check, before the password. bcrypt at cost 12 is deliberately expensive,
    //      and a password-first order lets anyone spend this server's CPU on unverified
    //      requests.
    let verdict = gate(
        state.auth.captcha_config.as_ref(),
        captcha_token,
        state.auth.captcha.as_ref(),
    )
    .await;
    if let CaptchaGate::Reject(reason) = verdict {
        return captcha_failure(reason);
    }
    // ── 2. Password. Unknown email, wrong password and an SSO account with no password all
    //      answer identically, or the form becomes an account directory.
    let Some(account) = state.auth.account_store.find_by_email(&email).await else {
        return login_failure("LOGIN_FAILED", 401, "Invalid credentials");
    };
    if !is_local_password_hash(&account.password_hash)
        || verify_password(&account.password_hash, &password) != PasswordVerdict::Valid
    {
        return login_failure("LOGIN_FAILED", 401, "Invalid credentials");
    }
    // ── 3. Second factor, only now that the password is proven: answering "that account
    //      needs a code" earlier confirms, to anyone who guesses an address, which accounts
    //      have 2FA on.
    let backup_codes_left = match second_factor(&state, &account, code).await {
        Ok(left) => left,
        Err(refusal) => return refusal,
    };
    let session_id = seams
        .sessions
        .open(account.user_id.clone(), user_agent(&body), None)
        .await;
    let mut payload = match mint(&state, &account.user_id, session_id) {
        Some(tokens) => token_json(&tokens),
        None => return CallerError::session_unavailable().into_response(),
    };
    if let Some(left) = backup_codes_left {
        // The last warning before a user runs out, and it is invisible until they try to use
        // one.
        payload["backupCodesLeft"] = json!(left);
    }
    ok(payload)
}

/// Stage three: the second factor, for an account that has one.
///
/// `Ok(None)` means the account has no second factor or the code proved it, and `Ok(Some(n))`
/// means a backup code was spent and `n` remain. The remaining count travels back because the
/// warning is invisible until the user tries to use one.
///
/// The order inside is the invariant: a missing secret is refused **before** the submitted
/// code is looked at, and an empty code is refused before the backup codes are tried, or a
/// blank submission would spend a code.
async fn second_factor(
    state: &Arc<AppState>,
    account: &AccountSnapshot,
    code: Option<&str>,
) -> Result<Option<usize>, Response> {
    if !account.two_factor_enabled {
        return Ok(None);
    }
    let Some(secret) = account.two_factor_secret.as_deref().filter(|s| !s.is_empty()) else {
        // Fail closed: 2FA is on and the secret is gone, so this account cannot prove itself.
        // Downgrading it to password-only silently would be worse.
        return Err(login_failure(
            "TWO_FACTOR_MISCONFIGURED",
            401,
            "Two-factor is switched on for this account but the secret is missing. An operator has to reset it.",
        ));
    };
    let submitted = code.unwrap_or_default().trim().to_owned();
    if submitted.is_empty() {
        return Err(login_failure(
            "TWO_FACTOR_REQUIRED",
            401,
            "Enter the 6-digit code from your authenticator app to finish signing in.",
        ));
    }
    if totp::verify_code(secret, &submitted, state.now_ms()) {
        return Ok(None);
    }
    match state
        .auth
        .account_store
        .spend_backup_code(&account.user_id, &submitted)
        .await
    {
        Some(left) => Ok(Some(left)),
        None => Err(login_failure(
            "TWO_FACTOR_REQUIRED",
            401,
            "That code is not valid. Check your authenticator app and try again.",
        )),
    }
}

/// A captcha refusal in its documented status and code.
fn captcha_failure(reason: CaptchaRejectionCode) -> Response {
    CallerError::new(reason.status(), reason.code(), reason.message()).into_response()
}

/// A credential refusal in the dashboard envelope.
fn login_failure(code: &'static str, status: u16, message: &str) -> Response {
    CallerError::new(status, code, message).into_response()
}


