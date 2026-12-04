//! The 415 was a real browser failure, so the first test builds the failing request.

use super::*;

use axum::extract::Json;
use axum::http::StatusCode;
use axum::routing::{get, post};
use axum::Router;
use serde_json::Value;
use tower::ServiceExt as _;

/// A handler shaped like the 44 dashboard write handlers: it deserializes a `Value`.
async fn echo(Json(body): Json<Value>) -> String {
    body.to_string()
}

/// A handler that reports the request's `Content-Type`, or `none`.
async fn content_type(request: Request) -> String {
    request
        .headers()
        .get(CONTENT_TYPE)
        .and_then(|value| value.to_str().ok())
        .unwrap_or("none")
        .to_owned()
}

fn app() -> Router {
    Router::new()
        .route("/echo", post(echo))
        .route("/see", get(content_type))
        .layer(axum::middleware::from_fn(fill_absent_json))
}

fn bare() -> Router {
    Router::new().route("/echo", post(echo))
}

fn post_no_body() -> Request {
    Request::builder()
        .method(Method::POST)
        .uri("/echo")
        .body(Body::empty())
        .expect("request")
}

async fn status(router: Router, request: Request) -> (StatusCode, String) {
    let response = router.oneshot(request).await.expect("response");
    let code = response.status();
    let bytes = axum::body::to_bytes(response.into_body(), 4096)
        .await
        .expect("body");
    (code, String::from_utf8_lossy(&bytes).into_owned())
}

/// **The bug, reproduced and fixed.** `useConversations.ts:137` posts with no body, so
/// no `Content-Type` is sent; axum's `Json` extractor is selected by that header and
/// refused the request with 415 without ever running the handler.
#[tokio::test]
async fn the_layer_answers_a_bodiless_write_that_a_json_handler_would_refuse() {
    let (code, body) = status(app(), post_no_body()).await;
    assert_eq!(code, StatusCode::OK, "the handler must run: {body}");
    assert_eq!(body, "{}", "the handler saw an empty object, as the TS did");
}

/// The counter-experiment: without the layer the same request is the 415 the operator
/// reported. This is what makes the test above evidence rather than decoration.
#[tokio::test]
async fn without_the_layer_the_same_request_is_the_reported_415() {
    let (code, _) = status(bare(), post_no_body()).await;
    assert_eq!(code, StatusCode::UNSUPPORTED_MEDIA_TYPE);
}

/// A request that carries a body is passed through untouched: the layer never reads it,
/// which is what keeps a streamed upload and an SSE proxy honest.
#[tokio::test]
async fn a_body_that_is_present_is_passed_through_untouched() {
    let request = Request::builder()
        .method(Method::POST)
        .uri("/echo")
        .header(CONTENT_TYPE, "application/json")
        .header(CONTENT_LENGTH, "14")
        .body(Body::from(r#"{"title":"x"}"#))
        .expect("request");
    let (code, body) = status(app(), request).await;
    assert_eq!(code, StatusCode::OK);
    assert_eq!(body, r#"{"title":"x"}"#);
}

/// A read is not a write; nothing is invented for it.
#[tokio::test]
async fn a_get_is_left_alone() {
    let request = Request::builder()
        .method(Method::GET)
        .uri("/see")
        .body(Body::empty())
        .expect("request");
    let (code, body) = status(app(), request).await;
    assert_eq!(code, StatusCode::OK);
    assert_eq!(body, "none");
}

#[test]
fn only_a_write_with_genuinely_no_body_is_absent() {
    let build = |method: Method, headers: &[(&str, &str)]| {
        let mut builder = Request::builder().method(method).uri("/echo");
        for (name, value) in headers {
            builder = builder.header(*name, *value);
        }
        builder.body(Body::empty()).expect("request")
    };

    assert!(absent(&build(Method::POST, &[])), "the reported request");
    assert!(absent(&build(Method::PUT, &[("content-length", "0")])));
    assert!(absent(&build(Method::PATCH, &[])));

    assert!(
        !absent(&build(Method::GET, &[])),
        "a read has no body to substitute"
    );
    assert!(
        !absent(&build(Method::DELETE, &[])),
        "the dashboard's deletes read no body"
    );
    assert!(
        !absent(&build(
            Method::POST,
            &[("content-type", "application/json")]
        )),
        "a declared type means the client sent something deliberate"
    );
    assert!(
        !absent(&build(Method::POST, &[("content-length", "42")])),
        "a declared length is a body"
    );
    assert!(
        !absent(&build(Method::POST, &[("transfer-encoding", "chunked")])),
        "a chunked body has no length until it arrives"
    );
}

/// The two headers the substitute writes must describe the body it writes, or a layer
/// downstream (admission's size check) reads a length that is not there.
#[test]
fn the_substituted_request_declares_what_it_carries() {
    let request = substitute(post_no_body());
    assert_eq!(
        request.headers().get(CONTENT_TYPE).and_then(|v| v.to_str().ok()),
        Some("application/json")
    );
    assert_eq!(
        request
            .headers()
            .get(CONTENT_LENGTH)
            .and_then(|v| v.to_str().ok()),
        Some(EMPTY_OBJECT.len().to_string().as_str())
    );
    assert_eq!(declared_length(request.headers()), Some(EMPTY_OBJECT.len()));
}
