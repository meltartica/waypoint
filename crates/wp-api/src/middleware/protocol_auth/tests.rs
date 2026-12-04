//! The two invariants `requireCaller` owns, plus the shape of the two credentials.
//!
//! Offline: fakes for all three seams, `oneshot` for the request, a counter for the
//! database round trip.

use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;

use axum::body::Body;
use axum::http::{header, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::post;
use axum::Router;
use futures::future::BoxFuture;
use tower::ServiceExt as _;
use wp_db::models::GatewayKeyRow;
use wp_db::queries::gateway_key::ResolvedKey;
use wp_db::queries::permissions::RoleGrant;
use wp_db::{AllOrList, JsonColumn};
use wp_types::Caller;

use super::*;
use crate::middleware::auth::looks_like_jwt;

fn epoch() -> chrono::NaiveDateTime {
    chrono::DateTime::from_timestamp(0, 0).expect("epoch").naive_utc()
}

/// The key row, built once so a test states only the field it is about.
pub fn key_row() -> GatewayKeyRow {
    GatewayKeyRow {
        id: "key-1".into(),
        user_id: "user-1".into(),
        name: "Production".into(),
        key_prefix: "wp-live".into(),
        key_hash: wp_core::sha256_hex("wp-live-secret"),
        active: true,
        allowed_models: JsonColumn::value_of(AllOrList::All),
        max_sessions: 0,
        rate_limits: JsonColumn::absent(),
        budget: JsonColumn::absent(),
        schedule: JsonColumn::absent(),
        previous_key_prefix: None,
        previous_key_hash: None,
        previous_key_expires_at: None,
        rotated_at: None,
        no_log: false,
        auto_resolve: false,
        config_manage: false,
        mcp_default: true,
        allowed_connections: JsonColumn::value_of(AllOrList::All),
        expires_at: None,
        last_used_at: None,
        created_at: epoch(),
        updated_at: epoch(),
    }
}

/// A `KeySource` that knows exactly one secret.
struct OneKey {
    present: bool,
    resolves: AtomicU64,
}

impl KeySource for OneKey {
    fn resolve<'a>(&'a self, digest: &'a str) -> BoxFuture<'a, Option<ResolvedKey>> {
        let wanted = wp_core::sha256_hex("wp-live-secret");
        Box::pin(async move {
            self.resolves.fetch_add(1, Ordering::SeqCst);
            if !self.present || digest != wanted {
                return None;
            }
            Some(ResolvedKey { key: key_row(), used_previous: false })
        })
    }
}

/// A `GrantSource` that counts its calls: the number is the invariant.
struct Spy {
    calls: AtomicU64,
    permissions: Vec<String>,
}

impl GrantSource for Spy {
    fn grants<'a>(&'a self, _user_id: &'a str) -> BoxFuture<'a, Option<RoleGrant>> {
        Box::pin(async move {
            self.calls.fetch_add(1, Ordering::SeqCst);
            Some(RoleGrant {
                role: "operator".into(),
                permissions: self.permissions.clone(),
                tenant_id: None,
            })
        })
    }
}

/// A policy that always throttles, for the ordering test.
struct Throttle;

impl KeyPolicy for Throttle {
    fn evaluate<'a>(
        &'a self,
        _key: &'a GatewayKeyRow,
        _input: &'a PolicyInput<'a>,
    ) -> BoxFuture<'a, PolicyVerdict> {
        Box::pin(async {
            PolicyVerdict::Refuse(ApiError::rate_limited(
                "rate_limit_exceeded",
                "This key is over its request limit.",
                Some(1),
            ))
        })
    }
}

/// A policy that refuses a budget with **no** retry hint: the wait is a period.
struct Budget;

impl KeyPolicy for Budget {
    fn evaluate<'a>(
        &'a self,
        _key: &'a GatewayKeyRow,
        _input: &'a PolicyInput<'a>,
    ) -> BoxFuture<'a, PolicyVerdict> {
        Box::pin(async {
            PolicyVerdict::Refuse(ApiError::rate_limited(
                "budget_exceeded",
                "This key has spent its budget.",
                None,
            ))
        })
    }
}

/// Reads the caller the guard put on the request, which is what a handler does.
async fn whoami(request: Request) -> Response {
    match request.extensions().get::<Caller>() {
        Some(caller) => {
            let kind = if caller.gateway_key_id.is_some() { "key" } else { "jwt" };
            format!("{}:{}:{}", caller.user_id, kind, caller.permissions.len()).into_response()
        }
        None => "anonymous".into_response(),
    }
}

fn app(state: Arc<AppState>) -> Router {
    Router::new()
        .route("/v1/chat/completions", post(whoami))
        .layer(axum::middleware::from_fn_with_state(state, protocol_guard))
}

fn key_request() -> Request {
    Request::builder()
        .method(axum::http::Method::POST)
        .uri("/v1/chat/completions")
        .header(header::AUTHORIZATION, "Bearer wp-live-secret")
        .body(Body::empty())
        .expect("request")
}

fn state_with(policy: Arc<dyn KeyPolicy>, grant: Arc<Spy>) -> Arc<AppState> {
    let mut state = crate::wiring::testing::state();
    state.auth.keys = Arc::new(OneKey { present: true, resolves: AtomicU64::new(0) });
    state.auth.key_policy = policy;
    state.auth.grants = grant;
    Arc::new(state)
}

/// **Invariant 4, first half.** Per-key policy runs **before** the role lookup: a
/// throttled request spends no database round trip.
///
/// The counter is the assertion. A guard that resolved permissions first would read
/// the row for a request it is about to refuse, and under a flood that read is the
/// load the limit exists to shed.
#[tokio::test]
async fn per_key_policy_runs_before_the_role_lookup() {
    let grant = Arc::new(Spy { calls: AtomicU64::new(0), permissions: vec![] });
    let state = state_with(Arc::new(Throttle), grant.clone());

    let response = app(state).oneshot(key_request()).await.expect("response");
    assert_eq!(response.status(), StatusCode::TOO_MANY_REQUESTS);
    assert_eq!(
        grant.calls.load(Ordering::SeqCst),
        0,
        "a throttled request must spend no DB round trip"
    );
    let body = axum::body::to_bytes(response.into_body(), 4096).await.expect("body");
    let parsed: serde_json::Value = serde_json::from_slice(&body).expect("json");
    assert_eq!(parsed["error"]["code"], serde_json::json!("rate_limit_exceeded"));
    assert_eq!(parsed["error"]["retryable"], serde_json::json!(true));
}

/// A budget refusal is a 429 with **no** `Retry-After`: every client in this
/// ecosystem backs off on a 429, and the wait is the rest of a billing period, so a
/// seconds header would be a lie.
#[tokio::test]
async fn a_budget_refusal_is_a_429_without_a_retry_hint() {
    let grant = Arc::new(Spy { calls: AtomicU64::new(0), permissions: vec![] });
    let state = state_with(Arc::new(Budget), grant.clone());
    let response = app(state).oneshot(key_request()).await.expect("response");
    assert_eq!(response.status(), StatusCode::TOO_MANY_REQUESTS);
    assert!(
        response.headers().get(header::RETRY_AFTER).is_none(),
        "a period-long wait must not be spelled in seconds"
    );
    assert_eq!(grant.calls.load(Ordering::SeqCst), 0);
}

/// **Invariant 4, second half.** A key-authenticated request carries the same
/// permissions the dashboard guard would resolve. An earlier version set `userId`
/// but left `permissions` empty, which denied every key-authenticated request and
/// made the MCP gate inert rather than restricted.
#[tokio::test]
async fn a_key_authenticated_request_resolves_permissions_like_the_dashboard_guard() {
    let grant = Arc::new(Spy {
        calls: AtomicU64::new(0),
        permissions: vec!["mcp.invoke".into(), "usage.view".into()],
    });
    let state = state_with(Arc::new(AllowAll), grant.clone());

    let response = app(state).oneshot(key_request()).await.expect("response");
    assert_eq!(response.status(), StatusCode::OK);
    let body = axum::body::to_bytes(response.into_body(), 4096).await.expect("body");
    assert_eq!(
        &body[..],
        b"user-1:key:2",
        "the caller is a key caller AND carries its role's grants"
    );
    assert_eq!(grant.calls.load(Ordering::SeqCst), 1, "exactly one role read");
}

/// **Invariant 5.** Revocation is checked **inside** token verification, so a
/// protocol surface that accepts a dashboard JWT inherits it.
///
/// The assertion is on the mechanism, not just the status: the session store was
/// consulted, which is only possible from inside `Verifier::verify`. A guard that
/// checked revocation itself would have to re-implement it on every surface, and one
/// of them would be missed — which is how "Revoke" ends exactly one of the four ways
/// a token can be presented.
#[tokio::test]
async fn revocation_is_checked_inside_token_verification_on_every_surface() {
    let mut state = crate::wiring::testing::state();
    let store = crate::wiring::testing::SessionStoreStub::revoked("session-1");
    state.auth.session_store = store.clone();
    let state = Arc::new(state);
    let token = crate::wiring::testing::access_token(&state, "user-1", Some("session-1"), 3600);

    let request = Request::builder()
        .method(axum::http::Method::POST)
        .uri("/v1/chat/completions")
        .header(header::AUTHORIZATION, format!("Bearer {token}"))
        .body(Body::empty())
        .expect("request");
    let response =
        app(state).oneshot(request).await.expect("response");
    assert_eq!(response.status(), StatusCode::UNAUTHORIZED);
    assert!(
        store.lookups() > 0,
        "the revocation check ran inside verification, on the protocol surface"
    );
}

/// An unknown or revoked key is one answer, so it cannot be used as an oracle.
#[tokio::test]
async fn an_unknown_key_is_refused_without_a_role_read() {
    let grant = Arc::new(Spy { calls: AtomicU64::new(0), permissions: vec![] });
    let mut state = state_with(Arc::new(AllowAll), grant.clone());
    Arc::get_mut(&mut state)
        .expect("sole owner")
        .auth
        .keys = Arc::new(OneKey { present: false, resolves: AtomicU64::new(0) });
    let response = app(state).oneshot(key_request()).await.expect("response");
    assert_eq!(response.status(), StatusCode::UNAUTHORIZED);
    assert_eq!(grant.calls.load(Ordering::SeqCst), 0);
}

/// The credential kind is decided structurally: three segments is a JWT, anything
/// else is a key. A prefix rule would break the moment a key is imported.
#[test]
fn the_credential_kind_is_decided_structurally() {
    assert!(looks_like_jwt("a.b.c"));
    assert!(!looks_like_jwt(&key_digest("wp-live-secret")));
    assert_eq!(key_digest("wp-live-secret").len(), 64, "a SHA-256 hex digest");
}
