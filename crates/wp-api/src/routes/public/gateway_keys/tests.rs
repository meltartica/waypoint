//! **Invariant 10**: `/v1/gateway-keys/usage` is never read as an identifier, plus the two
//! policy refusals a key editor can produce.

use super::*;
use super::rotation::{grace_hours, validate_policy};
use crate::routes::public::harness::{app, bearer, get, send};
use crate::routes::public::seams::{pg::stub, Seams, Users};
use axum::http::StatusCode;
use futures::future::BoxFuture;
use serde_json::json;
use std::sync::Arc;

/// **Invariant 10.** The literal path is answered as the usage document, not as a key id.
///
/// The wrong answer is a 404 that looks like a missing row — the most expensive kind of wrong
/// answer, because it sends an operator looking for a bug in their data. The assertion is on
/// the shape, not on the registration order.
#[tokio::test]
async fn the_usage_path_is_never_read_as_an_identifier() {
    let state = Arc::new(crate::wiring::testing::state());
    let token = bearer(&state);
    let response = send(
        &app(state, seams_with_admin()),
        get("/v1/gateway-keys/usage", Some(&token)),
    )
    .await;
    assert_eq!(response.status, StatusCode::OK, "{}", response.body);
    let payload = response.json();
    assert_eq!(payload["success"], json!(true));
    assert!(payload["data"]["keys"].is_array());
    assert!(payload["data"].get("scope").is_some(), "the usage document, not a key row");
    assert!(payload["data"].get("id").is_none(), "it is not a key row");
}

/// The listing needs `keys.view`, which the seeded operator does **not** hold: read and write
/// routes are both gated, or a narrow role could still enumerate keys.
#[tokio::test]
async fn listing_keys_needs_keys_view() {
    let state = Arc::new(crate::wiring::testing::state());
    let token = bearer(&state);
    let response = send(&app(state, stub::seams()), get("/v1/gateway-keys", Some(&token))).await;
    assert_eq!(response.status, StatusCode::FORBIDDEN);
    assert_eq!(response.json()["error"]["code"], json!("FORBIDDEN"));
}

/// A key is stored as a digest and shown once: handing `keyHash` back would turn a one-time
/// display into a permanent credential.
#[test]
fn the_generated_key_is_stored_as_a_digest_and_shown_once() {
    let (key, prefix, digest) = generate_key();
    assert!(key.starts_with("sk_"));
    assert_eq!(prefix.len(), 11);
    assert!(key.starts_with(&prefix));
    assert_eq!(digest, crate::middleware::protocol_auth::key_digest(&key));
    assert_eq!(digest.len(), 64, "SHA-256 hex");
    assert_ne!(digest, key, "the digest is not the secret");
}

/// A grace window outside the documented range is refused rather than silently clamped: a
/// silently capped value leaves the operator believing they set something else.
#[test]
fn a_nonsense_grace_window_is_refused_not_clamped() {
    assert!(grace_hours(&json!({ "hours": 0 }), "hours").is_err());
    assert!(grace_hours(&json!({ "hours": 721 }), "hours").is_err());
    assert_eq!(grace_hours(&json!({}), "hours").expect("default"), 24.0);
    assert!(grace_hours(&json!({ "hours": "soon" }), "hours").is_ok(), "a default applies");
}

/// `0` means unlimited and a negative is malformed; a budget of zero has two plausible
/// readings, so it is refused rather than guessed.
#[test]
fn a_zero_budget_and_a_negative_session_cap_are_refused() {
    assert!(validate_policy(&json!({ "budget": { "limitUsd": 0 } })).is_some());
    assert!(validate_policy(&json!({ "budget": { "limitUsd": 5 } })).is_none());
    assert!(validate_policy(&json!({ "maxSessions": -1 })).is_some());
    assert!(validate_policy(&json!({ "maxSessions": 0 })).is_none());
}

/// Seams whose user table answers one row, so a permitted caller reaches storage.
fn seams_with_admin() -> Arc<Seams> {
    let base = stub::seams();
    Arc::new(Seams {
        users: Arc::new(OneUser),
        sessions: base.sessions.clone(),
        keys: base.keys.clone(),
        configs: base.configs.clone(),
        settings: base.settings.clone(),
        people: base.people.clone(),
    })
}

/// One user, so nothing here depends on a database.
struct OneUser;

impl Users for OneUser {
    fn count(&self) -> BoxFuture<'_, Option<i64>> {
        Box::pin(async { Some(1) })
    }
    fn find(&self, _user_id: String) -> BoxFuture<'_, Option<super::super::seams::UserView>> {
        Box::pin(async { None })
    }
    fn id_for_email(&self, _email: String) -> BoxFuture<'_, Option<String>> {
        Box::pin(async { None })
    }
    fn create(&self, _new: super::super::seams::NewUser) -> BoxFuture<'_, Result<String, String>> {
        Box::pin(async { Err("not used".to_owned()) })
    }
    fn update_profile(
        &self,
        _user_id: String,
        _name: Option<String>,
        _email: Option<String>,
    ) -> BoxFuture<'_, Result<(), String>> {
        Box::pin(async { Ok(()) })
    }
    fn set_password(&self, _user_id: String, _hash: String) -> BoxFuture<'_, bool> {
        Box::pin(async { true })
    }
    fn set_two_factor(
        &self,
        _user_id: String,
        _enabled: bool,
        _secret: Option<String>,
        _codes: Option<Vec<String>>,
    ) -> BoxFuture<'_, bool> {
        Box::pin(async { true })
    }
}
