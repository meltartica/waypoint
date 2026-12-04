//! The router, the layer stack, and the mount table.
//!
//! ## The order, outermost first
//!
//! ```text
//! admission → request id → audit → cors → trace → body → router → guard → handler
//! ```
//!
//! - **Admission is applied last**, which makes it outermost — the only position where
//!   it can replace the response body and see the real end of a stream
//!   ([`crate::middleware::admission`]).
//! - **Audit is in front of every route**, registered here rather than per router, so a
//!   router added later inherits it ([`crate::middleware::audit`]).
//! - **Request id before audit**, so a coarse entry and the access log share one id.
//!
//! ## The mount table
//!
//! [`MOUNTS`] is the prefix list `apps/api/src/index.ts` mounts, in an order that puts
//! every more-specific prefix first (`/settings/legal` before `/settings`,
//! `/v1/config` before `/v1`). [`routes`](crate::routes) is a placeholder in this build:
//! it holds the health route and an empty mount table, and the handler agent fills it
//! in.
//!
//! ## Route order, restated for axum
//!
//! `AGENTS.md` §11 trap 13 is a Hono fact: Hono dispatches to the **first** matching
//! pattern, so `/mcp/check-all` declared after `/:slug` is read as a slug named
//! "check-all". axum's router is a trie that prefers a **literal** segment over a
//! parameter regardless of registration order, so that specific trap cannot recur — and
//! the test below registers the parameter *first* to prove it. The rule that survives
//! is the one about dispatch-as-data: `wp-features`' [`RouteTable`] encodes the MCP
//! router's order and answers a wrong order with the wrong handler, which is why the
//! mount table keeps literals first too.

use std::sync::Arc;

use axum::Router;

use crate::middleware;
use crate::state::AppState;

/// One mounted prefix.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Mount {
    /// The path prefix, as nginx proxies it.
    pub prefix: &'static str,
    /// The router's name in `apps/api/src/routes/`, for navigation.
    pub router: &'static str,
}

/// A mounted prefix. `const fn` so [`MOUNTS`] is a value rather than a lazy table.
pub const fn mount(prefix: &'static str, router: &'static str) -> Mount {
    Mount { prefix, router }
}

/// The mount table, in the order `apps/api/src/index.ts` mounts it.
///
/// A more-specific prefix comes first where two share a stem. axum nests by prefix and
/// matches the longest registered path, so the order is defensive rather than
/// load-bearing here — but keeping it identical to the TS file is what lets a reader
/// diff the two.
pub const MOUNTS: &[Mount] = &[
    mount("/healthz", "health"),
    mount("/health", "health"),
    mount("/auth", "auth + oidc"),
    mount("/account", "account"),
    mount("/accounts", "accounts"),
    mount("/providers", "providers"),
    mount("/oauth", "oauth"),
    mount("/quota", "quota"),
    mount("/models", "models-admin"),
    mount("/prices", "prices"),
    mount("/users", "users-admin"),
    mount("/tenants", "tenants"),
    // More specific first: `/settings/instance` and `/settings/legal` must not be
    // swallowed by `/settings`.
    mount("/settings/instance", "instance-settings"),
    mount("/settings/legal", "legal (admin)"),
    mount("/settings", "settings"),
    mount("/legal", "legal (public)"),
    mount("/conversations", "conversations"),
    mount("/personalization", "personalization"),
    mount("/memories", "memories"),
    mount("/knowledge", "knowledge"),
    mount("/skills", "skills"),
    mount("/quick-answers", "quick-answers"),
    mount("/scheduled-tasks", "scheduled-tasks"),
    mount("/mcp", "mcp"),
    mount("/cache", "cache"),
    mount("/requests", "replay"),
    mount("/tokens", "tokens + billing"),
    mount("/budgets", "budgets"),
    mount("/notifications", "notifications"),
    mount("/system", "routing + aliases"),
    mount("/webhooks", "webhooks"),
    mount("/audit", "audit"),
    // `/v1/config` before `/v1`: the config router answers with a key that carries
    // `configManage`, and a `/v1` catch-all would shadow it.
    mount("/v1/config", "provider-config (key)"),
    mount("/v1", "chat + models + anthropic + responses + gateway-keys"),
    mount("/v1beta", "gemini"),
    mount("/api", "ollama"),
    mount("/config", "provider-config (jwt)"),
];

/// Where a prefix sits in [`MOUNTS`], or `None` when it is not mounted.
pub fn position_of(prefix: &str) -> Option<usize> {
    MOUNTS.iter().position(|entry| entry.prefix == prefix)
}

/// The cross-cutting stack, over an already-built router.
pub fn layer_stack(app: Router, state: &Arc<AppState>) -> Router {
    // Innermost first: tower wraps, so the last `.layer` is the outermost.
    let app = middleware::logging::with_trace(app);
    // In front of the router, behind everything that inspects the request: a write that
    // carries no body gets `{}` rather than a 415 from `Json`'s content-type check
    // ([`middleware::json_body`]).
    let app = app.layer(axum::middleware::from_fn(
        middleware::json_body::fill_absent_json,
    ));
    let app = app.layer(middleware::cors::layer(&state.infra.config.cors_origin));
    let app = app.layer(axum::middleware::from_fn_with_state(
        state.clone(),
        middleware::audit::audit_mutations,
    ));
    let app = app.layer(axum::middleware::from_fn(middleware::request_id::attach));
    // Outermost: it replaces the response body, so nothing may wrap it.
    app.layer(state.infra.admission.layer())
}

/// The whole application: routes plus the layer stack.
pub fn router(state: Arc<AppState>) -> Router {
    let routes = crate::routes::router(state.clone());
    layer_stack(routes, &state)
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::body::Body;
    use axum::http::{Method, StatusCode};
    use axum::routing::{get, post};
    use tower::ServiceExt as _;
    use wp_features::mcp::route::{DashboardRoute, PublicHandler, Resolution, RouteTable};

    async fn hit(app: &Router, method: Method, path: &'static str) -> String {
        let response = app
            .clone()
            .oneshot(
                axum::extract::Request::builder()
                    .method(method)
                    .uri(path)
                    .body(Body::empty())
                    .expect("request"),
            )
            .await
            .expect("response");
        assert_eq!(response.status(), StatusCode::OK, "{path}");
        let body = axum::body::to_bytes(response.into_body(), 1024).await.expect("body");
        String::from_utf8_lossy(&body).into_owned()
    }

    /// **Invariant 7, part one.** A literal segment wins over a parameter, and it wins
    /// regardless of registration order — the parameter is registered **first** here on
    /// purpose. That is the difference between axum and Hono: the TS trap
    /// (`/mcp/check-all` read as a slug) cannot recur, and this test is the proof a
    /// future reader can point at.
    #[tokio::test]
    async fn route_order_beats_specificity_and_a_literal_segment_wins() {
        let app = Router::new()
            // The params first: if order beat specificity, these would shadow the
            // literals registered after them.
            .route("/mcp/{slug}", post(|| async { "slug" }))
            .route("/mcp/check-all", post(|| async { "check-all" }))
            .route("/v1/gateway-keys/{id}", get(|| async { "id" }))
            .route("/v1/gateway-keys/usage", get(|| async { "usage" }))
            .route("/conversations/{id}", get(|| async { "id" }))
            .route("/conversations/folders", get(|| async { "folders" }));

        assert_eq!(hit(&app, Method::POST, "/mcp/check-all").await, "check-all");
        assert_eq!(hit(&app, Method::POST, "/mcp/some-server").await, "slug");
        assert_eq!(hit(&app, Method::GET, "/v1/gateway-keys/usage").await, "usage");
        assert_eq!(hit(&app, Method::GET, "/v1/gateway-keys/key-1").await, "id");
        assert_eq!(hit(&app, Method::GET, "/conversations/folders").await, "folders");
        assert_eq!(hit(&app, Method::GET, "/conversations/conv-1").await, "id");
    }

    /// The MCP router's own order, as data. `wp-features` keeps it as a [`RouteTable`]
    /// precisely so the trap is a value: the documented order answers `/check-all` with
    /// the dashboard handler, and the wrong order answers it as a slug.
    #[test]
    fn the_mcp_table_reads_check_all_as_a_handler_and_not_as_a_slug() {
        let documented = RouteTable::documented();
        assert_eq!(
            documented.resolve(wp_features::mcp::Method::Post, "/mcp/check-all"),
            Resolution::Dashboard(DashboardRoute::CheckAll)
        );
        let wrong = RouteTable::check_all_after_wildcard();
        assert_eq!(
            wrong.resolve(wp_features::mcp::Method::Post, "/mcp/check-all"),
            Resolution::Public(PublicHandler::Post, Some("check-all".to_owned())),
            "the trap: a slug named check-all"
        );
    }

    /// **Invariant 7, part two.** A dashboard route must not collide with a proxied
    /// prefix, and the mount table lists every more-specific prefix first, so a reader
    /// diffing it against `index.ts` sees the same order.
    #[test]
    fn the_mount_table_lists_the_specific_prefix_first() {
        for (specific, general) in [
            ("/settings/legal", "/settings"),
            ("/settings/instance", "/settings"),
            ("/v1/config", "/v1"),
            ("/healthz", "/health"),
        ] {
            let specific_at = position_of(specific).unwrap_or_else(|| panic!("{specific} is not mounted"));
            let general_at = position_of(general).unwrap_or_else(|| panic!("{general} is not mounted"));
            assert!(specific_at < general_at, "{specific} must precede {general}");
        }
        // The public legal mount is separate from the admin one: inside an auth router
        // it would 401 for exactly its audience.
        assert!(position_of("/legal").is_some());
        assert_eq!(MOUNTS.iter().filter(|m| m.prefix == "/healthz").count(), 1);
    }

    /// The stack is assembled without touching a database and the health route answers:
    /// the cheapest possible proof that `router` is total.
    #[tokio::test]
    async fn the_assembled_router_answers_its_liveness_route() {
        let state = Arc::new(crate::wiring::testing::state());
        let app = router(state);
        let response = app
            .oneshot(
                axum::extract::Request::builder()
                    .uri("/healthz")
                    .body(Body::empty())
                    .expect("request"),
            )
            .await
            .expect("response");
        assert_eq!(response.status(), StatusCode::OK);
        assert!(
            response.headers().get(crate::middleware::request_id::HEADER).is_some(),
            "every response carries the correlation id"
        );
    }
}
