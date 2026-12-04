//! Dispatch, proved rather than asserted by declaration order.
//!
//! `AGENTS.md` §11 trap 13: a literal that is registered after a `{id}` route is read as an id,
//! and the answer looks like a missing row. axum's router is a trie that prefers a literal
//! segment regardless of registration order, so the trap cannot recur here — but "cannot
//! recur" is a claim, and a claim about dispatch is worth a test that fires the literal.
//!
//! Every assertion below is a response **only the literal's own handler** can produce. That is
//! the point: a 404 from a misroute and a 404 from a missing row are the same status, so the
//! test picks a distinguishable answer.

use axum::http::StatusCode;
use serde_json::json;
use wp_types::permissions::Permission;

use super::harness::{app, fire, StaticGrants};

/// **Invariant 3.** `/mcp/check-all` is a literal, and a literal that is read as a slug is
/// the bug `AGENTS.md` §11 trap 13 records: the dashboard endpoint never ran and the answer
/// looked like a missing row. A caller without `mcp.view` gets a **403** here, which only
/// the `check-all` route can produce — `POST /mcp/{id}` is not registered, so a misroute
/// would be a 405.
#[tokio::test]
async fn check_all_answers_as_itself_and_not_as_an_id() {
    let (state, router) = app(StaticGrants::none());
    let (status, response) = fire(&router, &state, "POST", "/mcp/check-all", None).await;
    assert_eq!(status, StatusCode::FORBIDDEN, "{response}");

    // And with the permission it dispatches to the handler, which there asks the database
    // for the caller's servers and answers 503 — again a status neither a misroute nor a
    // missing row produces, and the one this harness can reach without a pool.
    let (state, router) = app(StaticGrants::holding(&[Permission::McpView]));
    let (status, response) = fire(&router, &state, "POST", "/mcp/check-all", None).await;
    assert_eq!(status, StatusCode::SERVICE_UNAVAILABLE, "{response}");
    assert!(response.contains("DATABASE_UNAVAILABLE"), "{response}");
}

/// **Invariant 3, conversations.** `folders`, `prompts` and `search` are literals registered
/// ahead of `{id}`. Each is proved by a response only its own handler can produce:
///
/// - `POST /conversations/folders` with no body is a **400** validation refusal; routed to
///   `{id}` it would be a 405, because `{id}` has no POST;
/// - `POST /conversations/prompts/all` likewise;
/// - `GET /conversations/search` with an empty query answers **200** with an empty list
///   without touching the database, where `{id}` would 503.
#[tokio::test]
async fn the_conversation_literals_are_read_as_handlers_and_not_as_ids() {
    let (state, router) = app(StaticGrants::none());

    let (status, response) = fire(&router, &state, "POST", "/conversations/folders", Some(json!({}))).await;
    assert_eq!(status, StatusCode::BAD_REQUEST, "folders create: {response}");
    assert!(response.contains("VALIDATION_ERROR"), "{response}");

    let (status, response) = fire(&router, &state, "POST", "/conversations/prompts/all", Some(json!({}))).await;
    assert_eq!(status, StatusCode::BAD_REQUEST, "saved prompt create: {response}");
    assert!(response.contains("VALIDATION_ERROR"), "{response}");

    let (status, response) = fire(&router, &state, "GET", "/conversations/search?q=", None).await;
    assert_eq!(status, StatusCode::OK, "empty search: {response}");
    assert!(response.contains("\"data\":[]"), "{response}");
}

/// **Invariant 3, roles.** The roles literal is registered for `GET` and `POST` only, so the
/// trap lives one level deeper: `/users/roles/{id}` must reach the **roles** router and demand
/// `roles.manage`, never be read as a user id.
///
/// A caller holding `users.manage` but not `roles.manage` is therefore refused with a 403
/// naming `roles.manage`, while the same method on a real user id passes that gate and reaches
/// the pool. The bare `DELETE /users/roles` is a **405**: there is no such route, and an answer
/// that looked like a missing row or a missing permission would send the reader hunting in the
/// wrong place.
#[tokio::test]
async fn the_roles_literal_is_not_read_as_a_user_id() {
    let (state, router) = app(StaticGrants::holding(&[Permission::UsersManage]));
    let (status, response) = fire(&router, &state, "DELETE", "/users/roles/probe", None).await;
    assert_eq!(status, StatusCode::FORBIDDEN, "{response}");
    assert!(response.contains("roles.manage"), "{response}");
    // The same method on a user id passes that gate and reaches the pool: a different answer,
    // which is what makes the assertion above about dispatch rather than gating.
    let (status, response) = fire(&router, &state, "DELETE", "/users/user-9", None).await;
    assert_ne!(status, StatusCode::FORBIDDEN, "{response}");
    let (status, response) = fire(&router, &state, "DELETE", "/users/roles", None).await;
    assert_eq!(status, StatusCode::METHOD_NOT_ALLOWED, "{response}");
}

/// **Invariant 6.** `/settings` is per-user preferences with no permission gate; the other
/// two settings surfaces need `settings.manage` / `usage.view`. A plain user reaches their
/// own settings and is refused on the instance ones.
#[tokio::test]
async fn own_settings_are_open_and_instance_settings_are_not() {
    let (state, router) = app(StaticGrants::none());

    // Own preferences: no gate. The handler validates before it reads anything.
    let (status, response) = fire(&router, &state, "PUT", "/settings", Some(json!("nope"))).await;
    assert_eq!(status, StatusCode::BAD_REQUEST, "{response}");
    assert!(response.contains("VALIDATION_ERROR"), "{response}");

    // Instance settings: refused, and the refusal names the permission.
    let (status, response) = fire(
        &router,
        &state,
        "PATCH",
        "/settings/instance",
        Some(json!({"gateway.maxBodyMb": 64})),
    )
    .await;
    assert_eq!(status, StatusCode::FORBIDDEN, "{response}");
    assert!(response.contains("settings.manage"), "{response}");

    let (status, response) = fire(&router, &state, "GET", "/settings/legal", None).await;
    assert_eq!(status, StatusCode::FORBIDDEN, "{response}");
    assert!(response.contains("usage.view"), "{response}");

    // The same read with `usage.view` answers from the registry, with no database: that is
    // how a reader can tell `/settings/instance` from `/settings`, which would 503.
    let (state, router) = app(StaticGrants::holding(&[Permission::UsageView]));
    let (status, response) = fire(&router, &state, "GET", "/settings/instance", None).await;
    assert_eq!(status, StatusCode::OK, "{response}");
    assert!(response.contains("auth.accessTokenTtl"), "{response}");
}

/// **Invariant 10.** The audit trail has no write or delete route, because a log an operator
/// can edit through the API is not evidence.
#[tokio::test]
async fn the_audit_surface_answers_reads_only() {
    let (state, router) = app(StaticGrants::everything());
    for (method, path) in [("GET", "/audit"), ("GET", "/audit/facets")] {
        let (status, _) = fire(&router, &state, method, path, None).await;
        assert_ne!(status, StatusCode::METHOD_NOT_ALLOWED, "{method} {path}");
        assert_ne!(status, StatusCode::NOT_FOUND, "{method} {path}");
    }
    for method in ["POST", "PUT", "PATCH", "DELETE"] {
        for path in ["/audit", "/audit/facets"] {
            let (status, _) = fire(&router, &state, method, path, Some(json!({}))).await;
            assert_eq!(
                status,
                StatusCode::METHOD_NOT_ALLOWED,
                "{method} {path} must not exist"
            );
        }
    }
}
