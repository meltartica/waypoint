//! The public MCP endpoint: `POST|GET /mcp/<slug>`.
//!
//! Possession of the slug **is** the capability (`AGENTS.md` §9): there is no token, no
//! JWT and no permission gate on this mount, and the row's own `enabled` switch is the
//! only switch that matters. That is the design the TypeScript gateway shipped, and the
//! CRUD that creates those rows is behind `mcp.view`/`mcp.manage` on the dashboard.
//!
//! ## Why this route is four lines and `wp-features` is the rest
//!
//! Every observable rule — the `Accept` check before the slug (406), a request answering
//! 200 JSON, a notification answering 202 **with no body**, `GET` answering 405 because
//! this gateway holds no server-initiated stream, and an unknown or disabled slug
//! answering 404 — is asserted in `crates/wp-features/src/mcp/endpoint.rs` against a
//! canned transport. This file exists to give that handler the two things a test cannot:
//! a row from `mcp_servers` and the transport that reaches it.
//!
//! ## The slug is loaded once, outside the handler
//!
//! [`Gateway`] takes a *synchronous* lookup, because a resolver that awaits would make
//! the route table's decision depend on a database. So the row is fetched first and the
//! closure serves that one row. The consequence is worth stating: the endpoint's 404 for
//! a disabled row comes from the SQL (`AND enabled = true`), not from the handler's
//! `publicly_reachable` filter — which is why both exist.
//!
//! ## A dashboard path that arrives here is a routing bug, not a request
//!
//! `RouteTable::documented()` is the MCP router as data, so it also resolves
//! `/mcp/check-all` — a **dashboard** handler. axum prefers a literal segment over a
//! parameter, so that path never reaches this mount; if it ever does, the answer is 405
//! naming the mistake rather than a 404 that would send an operator looking for a
//! missing row.

use std::sync::Arc;

use axum::body::Bytes;
use axum::extract::{Path, State};
use axum::http::{HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::Json;
use serde_json::{json, Value};
use wp_features::mcp::endpoint::{Dispatch, Gateway, GatewayResponse, PublicRequest};
use wp_features::mcp::route::RouteTable;

use crate::state::AppState;
use crate::wiring::mcp_servers::{AnyTransport, PgMcpServers};
use crate::wiring::tool_runner::McpServers;

/// `POST /mcp/<slug>`: one JSON-RPC message in, one answer out.
///
/// The path parameter is written `{id}` in the mount, not `{slug}`, for one reason: the
/// dashboard's own `/mcp/{id}` (PATCH/DELETE) is already registered on this prefix, and
/// axum's matcher refuses two names for one segment. The value **is** the slug — the
/// public endpoint is keyed by it and the CRUD routes are keyed by the row id, and they
/// are the same string only when nobody renamed the server.
pub async fn post_endpoint(
    State(state): State<Arc<AppState>>,
    Path(slug): Path<String>,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    let path = format!("/mcp/{slug}");
    let accept = header(&headers, "accept");
    // A body that is not JSON is `None`, which the handler turns into the spec's
    // `-32700 Parse error` rather than a 400 from an extractor: the envelope has to be
    // JSON-RPC here, because that is what the client is speaking.
    let parsed = serde_json::from_slice::<Value>(&body).ok();
    let request = PublicRequest::post(path.as_str(), accept.as_str(), parsed);
    answer(&state, &slug, request).await
}

/// `GET /mcp/<slug>`: not a stream, and the handler says so in the caller's envelope.
pub async fn get_endpoint(
    State(state): State<Arc<AppState>>,
    Path(slug): Path<String>,
) -> Response {
    let path = format!("/mcp/{slug}");
    answer(&state, &slug, PublicRequest::get(path.as_str())).await
}

/// Dispatch one request with the row and the transport this process actually has.
async fn answer(state: &Arc<AppState>, slug: &str, request: PublicRequest<'_>) -> Response {
    let servers = PgMcpServers::new(state.infra.pool.clone());
    let row = servers.by_slug(slug).await;
    let transport = AnyTransport::new((*state.features.mcp_http).clone());
    let routes = RouteTable::documented();
    let lookup = |asked: &str| (asked == slug).then(|| row.clone()).flatten();
    let gateway = Gateway {
        routes: &routes,
        transport: &transport,
        lookup,
    };
    match gateway.handle(request).await {
        Dispatch::Answered(response) => render(response),
        Dispatch::Dashboard(route) => {
            tracing::warn!(
                slug,
                ?route,
                "a dashboard MCP route reached the public mount; axum should have matched the literal first"
            );
            let body = json!({
                "jsonrpc": "2.0",
                "id": Value::Null,
                "error": {
                    "code": -32601,
                    "message": "This path is a dashboard route, not a public MCP endpoint",
                },
            });
            (StatusCode::METHOD_NOT_ALLOWED, Json(body)).into_response()
        }
    }
}

/// A [`GatewayResponse`] as an HTTP response: the 202 carries no body at all.
fn render(response: GatewayResponse) -> Response {
    let status = StatusCode::from_u16(response.status).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR);
    match response.body {
        Some(body) => (status, Json(body)).into_response(),
        None => status.into_response(),
    }
}

/// One header, verbatim, or an empty string.
fn header(headers: &HeaderMap, name: &str) -> String {
    headers
        .get(name)
        .and_then(|value| value.to_str().ok())
        .unwrap_or_default()
        .to_owned()
}

#[cfg(test)]
mod tests;
