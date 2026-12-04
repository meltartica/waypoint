//! The permission sweeps: every declared route refuses a caller who does not hold it.
//!
//! These are the tests that make `AGENTS.md` §7 true rather than aspirational. Reading the
//! table and firing it is the difference between "we gate the writes" and "we gate what the
//! table says we gate": a handler whose gate parameter was dropped fails here, and a route
//! added to the table without one fails the personal-surface sweep below.

use axum::http::StatusCode;
use serde_json::json;

use crate::routes::admin::{probe_path, ROUTES};

use super::harness::{app, everything_but, fire, fire_anonymous, StaticGrants};

/// **Invariant 1, read half and write half.** Gating only the writes let a narrow role
/// still list accounts, MCP servers and keys. Every route in this subtree that the
/// TypeScript gates refuses a caller who does not hold that exact permission — reads
/// included — and the refusal names the permission rather than a role.
#[tokio::test]
async fn every_declared_route_refuses_a_caller_without_its_permission() {
    let mut checked = 0;
    for entry in ROUTES.iter().filter(|entry| entry.gate.is_some()) {
        let permission = entry.gate.expect("filtered to gated routes");
        let (state, router) = app(everything_but(permission));
        let path = probe_path(entry.path);
        let body = (entry.method == "POST" || entry.method == "PUT" || entry.method == "PATCH")
            .then(|| json!({}));
        let (status, response) = fire(&router, &state, entry.method, &path, body).await;
        assert_eq!(
            status,
            StatusCode::FORBIDDEN,
            "{} {} must refuse a caller without {}: {response}",
            entry.method,
            entry.path,
            permission.as_str()
        );
        assert!(
            response.contains(permission.as_str()),
            "{} {} must name {} in its refusal: {response}",
            entry.method,
            entry.path,
            permission.as_str()
        );
        checked += 1;
    }
    assert!(checked > 70, "the table declares the whole dashboard, not a sample");
}

/// The same sweep with **no** grants at all: an empty permission list denies everything,
/// which is what made the MCP gate inert rather than restricted once.
#[tokio::test]
async fn an_empty_grant_list_is_refused_everywhere_a_gate_is_declared() {
    for entry in ROUTES.iter().filter(|entry| entry.gate.is_some()) {
        let (state, router) = app(StaticGrants::none());
        let path = probe_path(entry.path);
        let (status, response) = fire(&router, &state, entry.method, &path, None).await;
        assert_eq!(
            status,
            StatusCode::FORBIDDEN,
            "{} {} with no grants: {response}",
            entry.method,
            entry.path
        );
    }
}

/// The documented exceptions, as a refusal: the personal surfaces declare no permission, so
/// a caller with no grants must **not** be refused — it must reach the handler and be
/// answered on its own merits (a validation refusal, a database error, or success).
#[tokio::test]
async fn the_personal_surfaces_are_open_to_any_signed_in_user() {
    for entry in ROUTES.iter().filter(|entry| entry.gate.is_none()) {
        let (state, router) = app(StaticGrants::none());
        let path = probe_path(entry.path);
        let (status, response) = fire(&router, &state, entry.method, &path, None).await;
        assert_ne!(
            status,
            StatusCode::FORBIDDEN,
            "{} {} is a personal route and must not be gated: {response}",
            entry.method,
            entry.path
        );
        assert_ne!(
            status,
            StatusCode::UNAUTHORIZED,
            "{} {} must accept a signed-in caller",
            entry.method,
            entry.path
        );
    }
}

/// No credential anywhere in the subtree is a 401, never an empty caller: a guard that let
/// the request through would make each handler's own lookup the real check, and one
/// forgotten lookup is one open route.
#[tokio::test]
async fn every_route_in_the_subtree_needs_a_credential() {
    let (_, router) = app(StaticGrants::everything());
    for entry in ROUTES {
        let path = probe_path(entry.path);
        let status = fire_anonymous(&router, entry.method, &path).await;
        assert_eq!(
            status,
            StatusCode::UNAUTHORIZED,
            "{} {path} answered without a credential",
            entry.method
        );
    }
}
