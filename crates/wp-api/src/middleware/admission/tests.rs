//! The two invariants only this layer can prove.
//!
//! Both are driven through a real `Router` with `ServiceExt::oneshot`, no database
//! and no network — the repository rule for every test in this crate.

use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;

use axum::body::Body;
use axum::extract::State;
use axum::http::{header, Method, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::Router;
use futures::StreamExt as _;
use tower::ServiceExt as _;

use super::*;

/// The limits, fixed, so a test states them instead of owning a settings snapshot.
struct Fixed {
    max_inflight: u32,
    max_body_bytes: u64,
}

impl Limits for Fixed {
    fn max_inflight(&self) -> u32 {
        self.max_inflight
    }

    fn max_body_bytes(&self) -> u64 {
        self.max_body_bytes
    }
}

/// How many times a handler ran, so "the handler never saw the body" is assertable.
type Hits = Arc<AtomicU64>;

fn hit(hits: &Hits) {
    hits.fetch_add(1, Ordering::SeqCst);
}

/// A body that never yields: the shape of a stream still waiting on a model.
async fn pending_body(State(hits): State<Hits>) -> Response {
    hit(&hits);
    let stream = futures::stream::pending::<Result<Bytes, std::io::Error>>();
    ([("content-type", "text/event-stream")], Body::from_stream(stream)).into_response()
}

/// A body that errors on its first read: a provider that died mid-stream.
async fn failing_body(State(hits): State<Hits>) -> Response {
    hit(&hits);
    let stream = futures::stream::iter(vec![Err::<Bytes, std::io::Error>(
        std::io::Error::other("upstream reset"),
    )]);
    Body::from_stream(stream).into_response()
}

/// A short body that completes: the ordinary buffered reply.
async fn short_body(State(hits): State<Hits>) -> Response {
    hit(&hits);
    "hello".into_response()
}

/// Echoes the body it received, so a rebound body is provably the one the handler
/// saw rather than a re-read of a consumed stream.
async fn echo_body(State(hits): State<Hits>, request: Request) -> Response {
    hit(&hits);
    match axum::body::to_bytes(request.into_body(), 1 << 20).await {
        Ok(bytes) => bytes.len().to_string().into_response(),
        Err(_) => StatusCode::BAD_REQUEST.into_response(),
    }
}

fn app(admission: &Arc<Admission>, hits: &Hits) -> Router {
    Router::new()
        .route("/v1/chat/completions", post(pending_body))
        .route("/v1/responses", post(failing_body))
        .route("/v1/messages", post(short_body))
        .route("/api/chat", post(echo_body))
        .route("/healthz", get(|| async { "ok" }))
        .with_state(hits.clone())
        // Outermost, over the finished router: the only place that sees the body end.
        .layer(admission.layer())
}

fn post_to(path: &'static str, body: Body) -> Request {
    Request::builder()
        .method(Method::POST)
        .uri(path)
        .body(body)
        .expect("a valid request")
}

/// **Invariant 1.** The slot is held until the response **stream** ends, and it is
/// released exactly once on all three exits: completion, error, and a body that is
/// dropped without ever being polled.
///
/// The streaming handler returns long before the model answers, so a release at
/// handler return would make the cap count handlers instead of generations — and a
/// double release would drift the counter below the truth until the cap rejected
/// nothing at all.
#[tokio::test]
async fn the_admission_slot_is_held_until_the_response_stream_ends() {
    let admission = Arc::new(Admission::new(Arc::new(Fixed {
        max_inflight: 4,
        max_body_bytes: 1 << 20,
    })));
    let counters = admission.counters().clone();
    let hits: Hits = Arc::new(AtomicU64::new(0));
    let app = app(&admission, &hits);

    // 1. A stream that never yields. The handler has returned; the slot is HELD.
    let pending = app
        .clone()
        .oneshot(post_to("/v1/chat/completions", Body::empty()))
        .await
        .expect("response");
    assert_eq!(pending.status(), StatusCode::OK);
    assert_eq!(counters.in_flight.load(Ordering::SeqCst), 1, "held after the handler returned");
    assert_eq!(counters.released.load(Ordering::SeqCst), 0, "nothing released yet");

    // 2. A body that errors releases on the error, not on the drop.
    let broken = app
        .clone()
        .oneshot(post_to("/v1/responses", Body::empty()))
        .await
        .expect("response");
    assert_eq!(counters.in_flight.load(Ordering::SeqCst), 2);
    let failed = axum::body::to_bytes(broken.into_body(), 64).await;
    assert!(failed.is_err(), "the body really did error");
    assert_eq!(counters.in_flight.load(Ordering::SeqCst), 1, "released on the error");
    assert_eq!(counters.released.load(Ordering::SeqCst), 1, "exactly once");

    // 3. A body that is dropped without being polled releases on drop.
    drop(pending);
    assert_eq!(counters.in_flight.load(Ordering::SeqCst), 0, "released on the drop");
    assert_eq!(counters.released.load(Ordering::SeqCst), 2, "exactly once");

    // 4. A body read to completion releases on completion.
    let complete = app
        .clone()
        .oneshot(post_to("/v1/messages", Body::empty()))
        .await
        .expect("response");
    let bytes = axum::body::to_bytes(complete.into_body(), 1024).await.expect("body");
    assert_eq!(&bytes[..], b"hello");
    assert_eq!(counters.released.load(Ordering::SeqCst), 3, "exactly once");
    assert_eq!(counters.in_flight.load(Ordering::SeqCst), 0);

    // 5. A path that does not generate takes no slot at all, so capping it would
    //    reject cheap traffic to protect a resource it never uses.
    let health = app
        .clone()
        .oneshot(
            Request::builder()
                .uri("/healthz")
                .body(Body::empty())
                .expect("request"),
        )
        .await
        .expect("response");
    assert_eq!(health.status(), StatusCode::OK);
    assert_eq!(counters.in_flight.load(Ordering::SeqCst), 0);
    assert_eq!(hits.load(Ordering::SeqCst), 3, "only the three generation handlers ran");
}

/// **Invariant 3.** A cap read from `Content-Length` alone is not a cap: a chunked or
/// HTTP/2 body declares no length at all, and neither does a request a runtime builds
/// from bytes. With no header the body is read **bounded** to the cap, and reading
/// stops at the cap rather than at the end of the body.
#[tokio::test]
async fn a_body_without_content_length_is_read_bounded_and_refused_over_the_cap() {
    let admission = Arc::new(Admission::new(Arc::new(Fixed {
        max_inflight: 8,
        max_body_bytes: 8,
    })));
    let counters = admission.counters().clone();
    let hits: Hits = Arc::new(AtomicU64::new(0));
    let app = app(&admission, &hits);

    // 100 chunks of 4 bytes, none of which is ever announced in a header.
    let polls = Arc::new(AtomicU64::new(0));
    let counter = polls.clone();
    let stream = futures::stream::iter(
        (0..100).map(|_| Ok::<Bytes, std::io::Error>(Bytes::from_static(b"abcd"))),
    )
    .map(move |item| {
        counter.fetch_add(1, Ordering::SeqCst);
        item
    });
    let request = Request::builder()
        .method(Method::POST)
        .uri("/api/chat")
        .body(Body::from_stream(stream))
        .expect("request");
    assert!(
        request.headers().get(header::CONTENT_LENGTH).is_none(),
        "this is the client the header check misses"
    );

    let response = app.clone().oneshot(request).await.expect("response");
    assert_eq!(response.status(), StatusCode::PAYLOAD_TOO_LARGE);
    assert_eq!(hits.load(Ordering::SeqCst), 0, "the handler never ran");
    assert_eq!(counters.too_large.load(Ordering::SeqCst), 1);
    assert_eq!(counters.in_flight.load(Ordering::SeqCst), 0, "a refused body takes no slot");
    assert!(
        polls.load(Ordering::SeqCst) < 10,
        "reading stopped at the cap, not at the end of a 100-chunk body (pulled {})",
        polls.load(Ordering::SeqCst)
    );

    // A body under the cap with no header is admitted AND arrives intact: the read
    // consumed the stream, so the request handed on must carry the bytes.
    let small = Request::builder()
        .method(Method::POST)
        .uri("/api/chat")
        .body(Body::from("hello"))
        .expect("request");
    assert!(small.headers().get(header::CONTENT_LENGTH).is_none());
    let response = app.oneshot(small).await.expect("response");
    assert_eq!(response.status(), StatusCode::OK);
    let body = axum::body::to_bytes(response.into_body(), 64).await.expect("body");
    assert_eq!(&body[..], b"5", "the handler saw the rebound body");
    assert_eq!(hits.load(Ordering::SeqCst), 1);
}

/// A declared `Content-Length` over the cap is refused without reading the body at
/// all, which is the cheap path and the one every ordinary client takes.
#[tokio::test]
async fn a_declared_content_length_over_the_cap_is_refused_without_reading() {
    let admission = Arc::new(Admission::new(Arc::new(Fixed {
        max_inflight: 8,
        max_body_bytes: 16,
    })));
    let counters = admission.counters().clone();
    let hits: Hits = Arc::new(AtomicU64::new(0));
    let app = app(&admission, &hits);

    let polls = Arc::new(AtomicU64::new(0));
    let counter = polls.clone();
    let stream = futures::stream::iter(
        (0..100).map(|_| Ok::<Bytes, std::io::Error>(Bytes::from_static(b"abcd"))),
    )
    .map(move |item| {
        counter.fetch_add(1, Ordering::SeqCst);
        item
    });
    let request = Request::builder()
        .method(Method::POST)
        .uri("/v1/chat/completions")
        .header(header::CONTENT_LENGTH, "400")
        .body(Body::from_stream(stream))
        .expect("request");

    let response = app.oneshot(request).await.expect("response");
    assert_eq!(response.status(), StatusCode::PAYLOAD_TOO_LARGE);
    assert_eq!(polls.load(Ordering::SeqCst), 0, "the body was never touched");
    assert_eq!(counters.too_large.load(Ordering::SeqCst), 1);
    assert_eq!(hits.load(Ordering::SeqCst), 0);
}
