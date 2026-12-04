//! `/account` is JWT-only and has **no permission gate**, both of which are asserted here.

use wp_auth::totp::otpauth_url;
use crate::routes::public::harness::{app, bearer, get, seams, send};
use axum::http::StatusCode;
use serde_json::json;
use std::sync::Arc;

/// **No permission gate.** A viewer with two grants must reach the page: `AGENTS.md` §4 gives
/// `/account` no gate precisely so the least privileged role can change its own password.
///
/// The stub user table has no rows, so the documented answer is 404 — what matters is that it
/// is neither 401 nor 403: the credential was accepted.
#[tokio::test]
async fn the_account_page_answers_a_viewer_with_no_special_permission() {
    let state = Arc::new(crate::wiring::testing::state());
    let token = bearer(&state);
    let response = send(&app(state, seams()), get("/account", Some(&token))).await;
    assert_eq!(response.status, StatusCode::NOT_FOUND);
    assert_eq!(response.json()["error"]["code"], json!("NOT_FOUND"));
}

/// A gateway key is not a dashboard session: it carries no session claim, so it may not act on
/// "my" account — and the refusal says why rather than looking like an expired token.
#[tokio::test]
async fn a_gateway_key_cannot_read_the_account_page() {
    let state = Arc::new(crate::wiring::testing::state());
    let response = send(&app(state, seams()), get("/account", Some("sk-not-a-jwt"))).await;
    assert_eq!(response.status, StatusCode::UNAUTHORIZED);
    assert!(response
        .json()["error"]["message"]
        .as_str()
        .unwrap_or_default()
        .contains("dashboard session"));
}

/// No credential at all is a 401 with the dashboard envelope, before any storage is read.
#[tokio::test]
async fn no_credential_is_a_401() {
    let state = Arc::new(crate::wiring::testing::state());
    let response = send(&app(state, seams()), get("/account/sessions", None)).await;
    assert_eq!(response.status, StatusCode::UNAUTHORIZED);
    assert_eq!(response.json()["success"], json!(false));
}

/// **Revoking does not delete the row, and not-found / not-yours / already-revoked answer the
/// same 404** — a 403 would confirm the row exists.
#[tokio::test]
async fn revoking_an_unknown_session_is_a_404_regardless_of_reason() {
    let state = Arc::new(crate::wiring::testing::state());
    let token = bearer(&state);
    let response = send(
        &app(state, seams()),
        axum::extract::Request::builder()
            .method(axum::http::Method::DELETE)
            .uri("/account/sessions/session-9")
            .header(axum::http::header::AUTHORIZATION, format!("Bearer {token}"))
            .body(axum::body::Body::empty())
            .expect("request"),
    )
    .await;
    assert_eq!(response.status, StatusCode::NOT_FOUND);
    assert_eq!(response.json()["error"]["code"], json!("SESSION_NOT_FOUND"));
}

/// The setup response is the only one that ever returns the secret, and the URL is built from
/// it rather than restated.
#[test]
fn the_otpauth_url_embeds_the_secret_and_the_account_name() {
    let secret = wp_auth::totp::generate_secret(20);
    let url = otpauth_url(&secret, "person@example.com", "Waypoint");
    assert!(url.starts_with("otpauth://totp/"));
    assert!(url.contains(&secret));
    assert!(url.contains("person%40example.com") || url.contains("person@example.com"));
}

/// `hasPassword` comes from the hash prefix: an SSO account's `sso:<random>` is not a password,
/// so "there is a hash" must not be read as "it can sign in with one".
#[test]
fn has_password_comes_from_the_hash_prefix() {
    assert!(wp_auth::password::is_local_password_hash("$2b$12$abc"));
    assert!(!wp_auth::password::is_local_password_hash("sso:deadbeef"));
}
