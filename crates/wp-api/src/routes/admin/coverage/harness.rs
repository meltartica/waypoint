//! Fixtures for the coverage sweeps: a grant list, a router, and one fired request.
//!
//! `StaticGrants` is a [`GrantSource`] that answers with exactly the permissions a test names,
//! which is the only way to say "this caller holds everything except `accounts.manage`" —
//! [`everything_but`] is that sentence. The router is the **production** router over a fixture
//! state, so a sweep tests the wiring rather than a mock of it.

use std::sync::Arc;

use axum::body::Body;
use axum::http::{Method, StatusCode};
use axum::Router;
use futures::future::BoxFuture;
use serde_json::Value;
use tower::ServiceExt as _;
use wp_db::queries::permissions::RoleGrant;
use wp_types::permissions::{Permission, ALL_PERMISSIONS, WILDCARD};

use crate::middleware::protocol_auth::GrantSource;
use crate::state::AppState;

/// A grant source that answers with exactly the permissions a test names.
pub(super) struct StaticGrants {
    permissions: Vec<String>,
}

impl StaticGrants {
    /// Exactly this list.
    pub(super) fn holding(permissions: &[Permission]) -> Self {
        Self {
            permissions: permissions.iter().map(|p| p.as_str().to_owned()).collect(),
        }
    }

    /// No permissions at all: a signed-in caller with a role that grants nothing.
    pub(super) fn none() -> Self {
        Self {
            permissions: Vec::new(),
        }
    }

    /// The wildcard, which is "everything, including permissions added later".
    pub(super) fn everything() -> Self {
        Self {
            permissions: vec![WILDCARD.to_owned()],
        }
    }
}

impl GrantSource for StaticGrants {
    fn grants<'a>(&'a self, _user_id: &'a str) -> BoxFuture<'a, Option<RoleGrant>> {
        let permissions = self.permissions.clone();
        Box::pin(async move {
            Some(RoleGrant {
                role: "test".into(),
                permissions,
                tenant_id: None,
            })
        })
    }
}

/// Every permission **except** the one under test, so the only reason the route can refuse
/// is the permission the TypeScript route declares.
pub(super) fn everything_but(permission: Permission) -> StaticGrants {
    StaticGrants {
        permissions: ALL_PERMISSIONS
            .iter()
            .filter(|candidate| **candidate != permission)
            .map(|candidate| candidate.as_str().to_owned())
            .chain(std::iter::once("providers.manage".to_owned()))
            .collect(),
    }
}

/// A state whose only caller holds `grants`, plus the router built from it.
pub(super) fn app(grants: StaticGrants) -> (Arc<AppState>, Router) {
    let mut state = crate::wiring::testing::state();
    state.auth.grants = Arc::new(grants);
    let state = Arc::new(state);
    let router = crate::routes::router(state.clone());
    (state, router)
}

/// The method a table row names.
pub(super) fn method_of(name: &str) -> Method {
    match name {
        "GET" => Method::GET,
        "POST" => Method::POST,
        "PUT" => Method::PUT,
        "PATCH" => Method::PATCH,
        "DELETE" => Method::DELETE,
        other => panic!("{other} is not a method this table declares"),
    }
}

/// Fire one request as `user-1`, with a real token and an optional JSON body.
pub(super) async fn fire(
    app: &Router,
    state: &AppState,
    method: &str,
    path: &str,
    body: Option<Value>,
) -> (StatusCode, String) {
    let token = crate::wiring::testing::access_token(state, "user-1", Some("session-1"), 3600);
    let payload = body
        .map(|value| value.to_string())
        .unwrap_or_default();
    let request = axum::extract::Request::builder()
        .method(method_of(method))
        .uri(path)
        .header(axum::http::header::AUTHORIZATION, format!("Bearer {token}"))
        .header(axum::http::header::CONTENT_TYPE, "application/json")
        .body(Body::from(payload))
        .expect("request");
    let response = app.clone().oneshot(request).await.expect("response");
    let status = response.status();
    let bytes = axum::body::to_bytes(response.into_body(), 16384)
        .await
        .expect("body");
    (status, String::from_utf8_lossy(&bytes).into_owned())
}

/// Fire one request with **no** credential at all, for the 401 sweep.
pub(super) async fn fire_anonymous(
    app: &Router,
    method: &str,
    path: &str,
) -> StatusCode {
    let request = axum::extract::Request::builder()
        .method(method_of(method))
        .uri(path)
        .body(Body::empty())
        .expect("request");
    app.clone()
        .oneshot(request)
        .await
        .expect("response")
        .status()
}
