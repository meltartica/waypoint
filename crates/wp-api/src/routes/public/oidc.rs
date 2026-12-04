//! `/auth/oidc/*` — single sign-on.
//!
//! Ported from `apps/api/src/routes/oidc.ts`. SSO is **off** unless `OIDC_ISSUER` **and**
//! `OIDC_CLIENT_ID` are both set, and "off" is the *no button* state: `POST /auth/oidc/start`
//! answers 404 rather than a 500, because a deployment that does not want SSO must not look
//! broken.
//!
//! ## What is here
//!
//! - `GET /auth/oidc/config` — the button's data: enabled, and the two public values.
//! - `POST /auth/oidc/start` — the captcha gate runs **before** the outbound discovery fetch
//!   (`AGENTS.md` §7), then `wp_auth`'s flow writes the PKCE state row and returns the
//!   authorization URL. POST rather than GET so the captcha token never lands in history, a
//!   `Referer` header or an access log.
//! - `GET /auth/oidc/callback` — consumes the state row, verifies the id_token, picks the
//!   role, finds or creates the account, and hands the browser a **single-use ticket**.
//! - `POST /auth/oidc/exchange` — redeems that ticket for the dashboard's tokens.
//!
//! ## Why every failure on the callback is a redirect
//!
//! This URL is loaded by a **browser following a redirect**, so a JSON error body renders as
//! a page of text in a window the user did not ask for. Every outcome therefore ends at
//! `/login?ssoError=…`, and the reason travels as one percent-encoded sentence.
//!
//! ## Why a ticket and not the tokens
//!
//! The callback holds a freshly minted session on the **server**. Putting the tokens in the
//! redirect would write them into browser history, the access log and every `Referer` the
//! dashboard later sends. So the URL carries 32 random bytes that expire in a minute and can
//! be redeemed exactly once, over XHR.

use std::sync::Arc;

use axum::extract::{Request, State};
use axum::http::{header, StatusCode};
use axum::response::{IntoResponse, Response};
use serde_json::{json, Value};
use wp_auth::captcha::{gate, CaptchaGate};
use wp_auth::oidc::discovery::Discovery;
use wp_auth::oidc::flow::Flow;
use wp_auth::oidc::provision::{resolve_role, upsert_user, Provisioned};
use wp_auth::oidc::ticket::{issue_login_ticket, redeem_login_ticket};

use crate::state::AppState;
use crate::wiring::sso::PgSsoDirectory;

use super::auth::tokens::{mint, token_json};
use super::common::{json_body, ok, CallerError};
use super::seams::request_seams;

/// The page every callback outcome lands on, so the reason is never a bare JSON body in a
/// window the user did not ask for.
const LOGIN_PAGE: &str = "/login";

/// The public half of the configuration.
///
/// **`enabled`, `issuer` and `buttonLabel` — not `clientId`.** The login page renders
/// `sso.buttonLabel` and falls back to its own default, so omitting the field silently
/// discarded an operator's chosen wording; the client id is not part of that contract at all,
/// and publishing it was the port inventing a field. The issuer *is* disclosed deliberately:
/// a person checking which identity provider they are about to be sent to is the point of SSO,
/// not a leak.
pub async fn config(State(state): State<Arc<AppState>>) -> Response {
    match &state.auth.oidc_config {
        Some(config) => ok(json!({
            "enabled": true,
            "issuer": config.issuer,
            "buttonLabel": config.button_label,
        })),
        None => ok(json!({ "enabled": false, "issuer": null, "buttonLabel": null })),
    }
}

/// `POST /auth/oidc/start`.
pub async fn start(State(state): State<Arc<AppState>>, request: Request) -> Response {
    let Some(config) = state.auth.oidc_config.clone() else {
        // The documented "no button" state.
        return CallerError::not_found("Single sign-on is not configured on this instance.")
            .into_response();
    };
    let limit = state.max_body_bytes() as usize;
    let body = match json_body(request, limit).await {
        Ok(body) => body,
        Err(err) => return err.into_response(),
    };
    // The captcha gate runs BEFORE the outbound discovery fetch: an unverified request must
    // not be able to make this server spend a round trip on somebody else's behalf.
    let token = body.get("captchaToken").and_then(Value::as_str);
    let verdict = gate(
        state.auth.captcha_config.as_ref(),
        token,
        state.auth.captcha.as_ref(),
    )
    .await;
    if let CaptchaGate::Reject(reason) = verdict {
        return CallerError::new(reason.status(), reason.code(), reason.message()).into_response();
    }
    let discovery = Discovery::new(state.auth.oidc_transport.clone());
    let flow = Flow {
        discovery: &discovery,
        store: state.auth.oidc_state.as_ref(),
        config: &config,
    };
    let redirect_to = body.get("redirectTo").and_then(Value::as_str);
    match flow.start(redirect_to, state.now_ms()).await {
        Ok(started) => ok(json!({ "authorizeUrl": started.url, "state": started.state })),
        Err(error) => CallerError::unavailable("OIDC_UNAVAILABLE", error.message()).into_response(),
    }
}

/// `GET /auth/oidc/callback`.
pub async fn callback(State(state): State<Arc<AppState>>, request: Request) -> Response {
    let Some(config) = state.auth.oidc_config.clone() else {
        return to_login_page("SSO_DISABLED", "Single sign-on is not configured.");
    };
    let query = request.uri().query().unwrap_or_default().to_owned();
    // The provider's own refusal — the user cancelled, consent was declined — arrives here
    // and not as a 4xx, so it has to be read before the code is.
    if let Some(error) = value_of(&query, "error") {
        return to_login_page("SSO_PROVIDER_ERROR", &error);
    }
    let (Some(code), Some(oidc_state)) = (value_of(&query, "code"), value_of(&query, "state"))
    else {
        return to_login_page("MISSING_CODE", "The provider returned no code and state.");
    };

    let directory = PgSsoDirectory::new(state.infra.pool.clone());
    let discovery = Discovery::new(state.auth.oidc_transport.clone());
    let flow = Flow {
        discovery: &discovery,
        store: state.auth.oidc_state.as_ref(),
        config: &config,
    };
    let completed = match flow.complete(&code, &oidc_state, state.now_ms()).await {
        Ok(completed) => completed,
        Err(error) => return to_login_page(error.code(), &error.message()),
    };

    let role = match resolve_role(&config, &completed.identity, &directory).await {
        Ok(role) => role,
        Err(refusal) => {
            tracing::warn!(
                email = %completed.identity.email,
                code = %refusal.code(),
                "an SSO identity was refused"
            );
            return to_login_page(refusal.code(), &refusal.reason());
        }
    };
    let user_id = match upsert_user(&config, &completed.identity, &role, &directory).await {
        Ok(Provisioned::Created { user_id }) => {
            tracing::info!(email = %completed.identity.email, %role, "an SSO account was created");
            user_id
        }
        Ok(Provisioned::Existing { user_id }) => user_id,
        Err(refusal) => return to_login_page(refusal.code(), &refusal.reason()),
    };

    // The ticket is the only credential that travels in a URL, and it is worth one minute
    // and one exchange. `None` means it was not written, which the user must be told rather
    // than sent to a link that cannot work.
    let Some(ticket) = issue_login_ticket(state.auth.tickets.as_ref(), &user_id, state.now_ms())
        .await
    else {
        return to_login_page("SSO_TICKET_FAILED", "The sign-in could not be completed.");
    };
    let target = completed.redirect_to.as_deref().unwrap_or("/");
    to(
        &format!("{LOGIN_PAGE}?ticket={}&redirect={}", ticket.ticket, encode(target)),
    )
}

/// `POST /auth/oidc/exchange` — redeem the login ticket for a session.
pub async fn exchange(State(state): State<Arc<AppState>>, request: Request) -> Response {
    if state.auth.oidc_config.is_none() {
        return CallerError::not_found("Single sign-on is not configured on this instance.")
            .into_response();
    }
    let limit = state.max_body_bytes() as usize;
    // The seams and the agent are read before the body consumes the request: the session
    // row records the agent, and a sign-in nobody can attribute to a device is the one
    // thing a session list exists to prevent.
    let seams = request_seams(&state, &request);
    let agent = agent_of(&request);
    let body = match json_body(request, limit).await {
        Ok(body) => body,
        Err(err) => return err.into_response(),
    };
    let ticket = body.get("ticket").and_then(Value::as_str).unwrap_or_default();
    if ticket.is_empty() {
        return CallerError::bad_request("MISSING_TICKET", "A ticket is required.").into_response();
    }
    // Redeeming is what makes the ticket single-use: a read followed by a write would let
    // two simultaneous exchanges both win.
    let Some(user_id) =
        redeem_login_ticket(state.auth.tickets.as_ref(), ticket, state.now_ms()).await
    else {
        return CallerError::new(
            401,
            "INVALID_TICKET",
            "This sign-in link has already been used or has expired. Sign in again.",
        )
        .into_response();
    };
    // SSO signs in like any other credential, so it is recorded like any other. Leaving it
    // out would make the one path this gateway cannot password-check the only one that never
    // appears in the session list — exactly where a user looks to notice a strange sign-in.
    let session_id = seams.sessions.open(user_id.clone(), agent, None).await;
    match mint(&state, &user_id, session_id) {
        Some(tokens) => ok(token_json(&tokens)),
        None => CallerError::session_unavailable().into_response(),
    }
}

/// The browser's user agent, bounded so a long header cannot bloat a row.
fn agent_of(request: &Request) -> Option<String> {
    request
        .headers()
        .get(header::USER_AGENT)
        .and_then(|value| value.to_str().ok())
        .map(|agent| agent.chars().take(512).collect())
}

/// One query-string parameter, percent-decoded where the provider encoded it.
pub(crate) fn value_of(query: &str, key: &str) -> Option<String> {
    query
        .split('&')
        .find_map(|pair| pair.strip_prefix(key).and_then(|rest| rest.strip_prefix('=')))
        .map(decode)
}

/// Percent-decode, treating `+` as a space.
///
/// The provider encodes the code and the state; leaving them encoded would send a verifier
/// that does not match and fail the exchange for a reason nothing logs.
fn decode(raw: &str) -> String {
    let bytes = raw.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut index = 0;
    while index < bytes.len() {
        match bytes[index] {
            b'+' => {
                out.push(b' ');
                index += 1;
            }
            b'%' if index + 2 < bytes.len() => {
                match u8::from_str_radix(&raw[index + 1..index + 3], 16) {
                    Ok(byte) => {
                        out.push(byte);
                        index += 3;
                    }
                    // A malformed escape is kept as written: the code is about to fail
                    // verification anyway, and rewriting it would hide why.
                    Err(_) => {
                        out.push(bytes[index]);
                        index += 1;
                    }
                }
            }
            byte => {
                out.push(byte);
                index += 1;
            }
        }
    }
    String::from_utf8_lossy(&out).into_owned()
}

/// Percent-encode everything outside the unreserved set, which is the one guarantee every
/// browser makes about a query string.
pub(crate) fn encode(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len());
    for byte in raw.bytes() {
        if byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'.' | b'_' | b'~') {
            out.push(char::from(byte));
        } else {
            out.push_str(&format!("%{byte:02X}"));
        }
    }
    out
}

/// A `302` with the target in `Location`.
///
/// Built by hand rather than with `Redirect::to`, which answers `303`: this is a plain
/// navigation, and the status is also the one the TypeScript build used, so a cached
/// client behaviour does not change under the port. `no-store` because the target carries
/// the ticket.
fn to(target: &str) -> Response {
    (StatusCode::FOUND, [(header::LOCATION, target), (header::CACHE_CONTROL, "no-store")])
        .into_response()
}

/// The sign-in page, carrying a code and one sentence.
///
/// This is the shape every callback failure takes: the browser asked for a page, so a JSON
/// body would render as text in a window nobody asked for.
fn to_login_page(code: &str, reason: &str) -> Response {
    to(&format!("{LOGIN_PAGE}?ssoError={}&reason={}", encode(code), encode(reason)))
}

#[cfg(test)]
mod tests;
