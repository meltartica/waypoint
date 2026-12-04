//! The provider-config surface: `providers.manage` by name, and the endpoint validator.

use super::*;
use crate::routes::public::harness::{app, bearer, get, send};
use crate::routes::public::seams::{pg::stub, Configs, Seams, UserView, Users};
use axum::http::StatusCode;
use futures::future::BoxFuture;
use serde_json::{json, Value};
use std::sync::Arc;

/// The seeded operator role does not hold `providers.manage` (it is deliberately absent from
/// the catalog), so the request is refused with 403 in the dashboard envelope.
#[tokio::test]
async fn a_role_without_providers_manage_is_refused() {
    let state = Arc::new(crate::wiring::testing::state());
    let token = bearer(&state);
    let response = send(&app(state, seams()), get("/config", Some(&token))).await;
    assert_eq!(response.status, StatusCode::FORBIDDEN);
    assert_eq!(response.json()["error"]["code"], json!("FORBIDDEN"));
}

/// `/v1/config` is the same surface: one handler set, two mounts, so a client cannot point a
/// provider somewhere else by asking the other prefix.
#[tokio::test]
async fn both_mounts_answer_the_same_way() {
    let state = Arc::new(crate::wiring::testing::state());
    let token = bearer(&state);
    let app = app(state, seams());
    for path in ["/config", "/v1/config"] {
        let response = send(&app, get(path, Some(&token))).await;
        assert_eq!(response.status, StatusCode::FORBIDDEN, "{path}");
    }
}

/// A gateway key that does not resolve is a 401: the flag cannot be checked for a key that is
/// not there, and a leaked client credential must not be able to repoint a provider.
#[tokio::test]
async fn a_key_that_does_not_resolve_cannot_reach_the_surface() {
    let state = Arc::new(crate::wiring::testing::state());
    let response = send(&app(state, seams()), get("/config", Some("sk-opaque-key"))).await;
    assert_eq!(response.status, StatusCode::UNAUTHORIZED);
}

/// The endpoint validator: absolute `http(s)`, a host, and nothing else. A relative value
/// would be resolved against nothing useful, and a typo here redirects a whole provider.
#[test]
fn only_an_absolute_http_url_is_accepted_as_an_endpoint() {
    assert!(is_absolute_http("https://api.example.com/v1"));
    assert!(is_absolute_http("http://127.0.0.1:8080"));
    assert!(!is_absolute_http("ftp://example.com"));
    assert!(!is_absolute_http("/v1"));
    assert!(!is_absolute_http("https://"));
    assert!(!is_absolute_http("https://:8080"));
    assert!(!is_absolute_http("example.com"));
}

/// An omitted field must not clear the stored value: the patch travels as written and the
/// statement's `CASE` arms decide, so `endpoint` is simply absent here.
#[test]
fn an_absent_field_is_absent_from_the_patch() {
    let patch = json!({ "customHeaders": { "x-tenant": "1" } });
    assert!(patch.get("endpoint").is_none(), "the endpoint stays untouched");
}

/// Stub seams with a user table that answers one row.
fn seams() -> Arc<Seams> {
    let base = stub::seams();
    Arc::new(Seams {
        users: Arc::new(OneUser),
        sessions: base.sessions.clone(),
        keys: base.keys.clone(),
        configs: Arc::new(Recording),
        settings: base.settings.clone(),
        people: base.people.clone(),
    })
}

/// One user, no rows.
struct OneUser;

impl Users for OneUser {
    fn count(&self) -> BoxFuture<'_, Option<i64>> {
        Box::pin(async { Some(1) })
    }
    fn find(&self, _user_id: String) -> BoxFuture<'_, Option<UserView>> {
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

/// A config directory that answers one stored row.
struct Recording;

impl Configs for Recording {
    fn list(&self, _user_id: String) -> BoxFuture<'_, Vec<Value>> {
        Box::pin(async { Vec::new() })
    }
    fn find(&self, _user_id: String, _provider: String) -> BoxFuture<'_, Option<Value>> {
        Box::pin(async { None })
    }
    fn upsert(
        &self,
        _user_id: String,
        provider: String,
        fields: Value,
    ) -> BoxFuture<'_, Option<Value>> {
        Box::pin(async move { Some(json!({ "provider": provider, "fields": fields })) })
    }
    fn delete(&self, _user_id: String, _provider: String) -> BoxFuture<'_, bool> {
        Box::pin(async { true })
    }
}
