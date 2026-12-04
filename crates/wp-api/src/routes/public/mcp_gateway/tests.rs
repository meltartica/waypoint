//! The public mount's own responsibilities: which status a request gets without a
//! database, and that a dashboard literal is not read as a slug.
//!
//! The rest of the gateway's contract — 200 JSON for a request, 202 with no body for a
//! notification, 405 for `GET` on a reachable row, 502 for an upstream failure — is
//! asserted in `crates/wp-features/src/mcp/endpoint.rs` against a canned transport,
//! because those need a row and this crate's test state has no database. Repeating them
//! here would mean hand-building a `Transport` to prove something already proven; what
//! cannot be proven there is the **mount**, and that is what these four tests do.

use std::sync::Arc;

use axum::body::Body;
use axum::http::{Method, Request, StatusCode};
use serde_json::{json, Value};
use tower::ServiceExt as _;

use crate::wiring::testing;

/// Both media types, which is what a real MCP client sends.
const BOTH: &str = "application/json, text/event-stream";

fn app() -> axum::Router {
    crate::app::router(Arc::new(testing::state()))
}

/// Fire one request and hand back the status and the parsed body.
async fn fire(method: Method, path: &str, accept: Option<&str>, body: Option<Value>) -> (StatusCode, Value) {
    let mut builder = Request::builder().method(method).uri(path);
    if let Some(accept) = accept {
        builder = builder.header("accept", accept);
    }
    let body = match body {
        Some(body) => {
            builder = builder.header("content-type", "application/json");
            Body::from(body.to_string())
        }
        None => Body::empty(),
    };
    let request = builder.body(body).expect("request");
    let response = app().oneshot(request).await.expect("response");
    let status = response.status();
    let bytes = axum::body::to_bytes(response.into_body(), 64 * 1024)
        .await
        .expect("body");
    let parsed = serde_json::from_slice(&bytes).unwrap_or(Value::Null);
    (status, parsed)
}

/// An unknown slug is a 404 **in the JSON-RPC envelope**, not an empty body: the client
/// is speaking JSON-RPC and a bare 404 gives it nothing to report.
#[tokio::test]
async fn an_unknown_slug_is_a_404_in_the_caller_envelope() {
    let message = json!({"jsonrpc":"2.0","id":1,"method":"tools/list"});
    let (code, body) = fire(Method::POST, "/mcp/nope", Some(BOTH), Some(message)).await;
    assert_eq!(code, StatusCode::NOT_FOUND);
    assert_eq!(body["jsonrpc"], json!("2.0"));
    assert_eq!(body["error"]["code"], json!(-32601));
    assert!(
        body["error"]["message"].as_str().unwrap_or_default().contains("nope"),
        "the message names the slug it could not find: {body}"
    );
}

/// The `Accept` check runs **before** the slug lookup, which is the only order a client
/// can observe: this request names a slug that does not exist and still gets 406.
#[tokio::test]
async fn one_media_type_is_406_before_the_slug_is_looked_up() {
    let message = json!({"jsonrpc":"2.0","id":1,"method":"tools/list"});
    let (code, body) = fire(Method::POST, "/mcp/nope", Some("application/json"), Some(message)).await;
    assert_eq!(code, StatusCode::NOT_ACCEPTABLE);
    assert_eq!(body["error"]["code"], json!(-32600));

    let (code, _) = fire(Method::POST, "/mcp/nope", None, None).await;
    assert_eq!(code, StatusCode::NOT_ACCEPTABLE, "no Accept header at all");
}

/// `GET` on an unknown slug is 404 rather than 405: the 405 means "this server exists
/// and offers no stream", so answering it for a slug nobody registered would tell a
/// client the opposite of the truth.
#[tokio::test]
async fn get_on_an_unknown_slug_is_404_and_not_the_no_stream_405() {
    let (code, body) = fire(Method::GET, "/mcp/nope", None, None).await;
    assert_eq!(code, StatusCode::NOT_FOUND);
    assert_eq!(body["error"]["code"], json!(-32601));
}

/// `POST /mcp/check-all` is a **dashboard** route. axum prefers the literal segment, so
/// it reaches the admin router and answers 401 without a token — the 406 an
/// `Accept`-only fetch would get if the literal had been read as a slug.
#[tokio::test]
async fn the_dashboard_literal_is_not_read_as_a_slug() {
    let (code, _) = fire(Method::POST, "/mcp/check-all", Some("application/json"), None).await;
    assert_eq!(
        code,
        StatusCode::UNAUTHORIZED,
        "the admin router owns this path; a slug read would have answered 406"
    );
}
