//! **Invariant 8**: NDJSON, never SSE — and only the two generations need a credential.

use super::*;
use crate::routes::public::harness::{
    app, bearer, get, post, seams, send, state_with, RecordingAdapter, Rows,
};
use axum::http::StatusCode;
use serde_json::Value;
use std::sync::Arc;
use wp_types::{FinishReason, TokenUsage};

fn chat_body(stream: bool) -> Value {
    json!({
        "model": "llama3",
        "messages": [{ "role": "user", "content": "hello" }],
        "stream": stream,
    })
}

/// **Invariant 8, the framing half.** Streaming is one JSON object per line, with no `data:`
/// prefix, and the content type says so.
#[tokio::test]
async fn streaming_is_ndjson_and_never_sse() {
    let adapter = RecordingAdapter::streaming(vec![
        StreamEvent::Text { delta: "hi".to_owned() },
        StreamEvent::Done {
            finish_reason: FinishReason::Stop,
            model: "llama3".to_owned(),
            id: "o1".to_owned(),
            usage: Some(TokenUsage::new(2, 1)),
        },
    ]);
    let rows = Arc::new(Rows::default());
    let state = Arc::new(state_with(adapter.clone(), rows, "llama3"));
    let token = bearer(&state);
    let response = send(
        &app(state, seams()),
        post("/api/chat", &chat_body(true), Some(&token)),
    )
    .await;
    assert_eq!(response.status, StatusCode::OK);
    assert_eq!(
        response.headers.get("content-type").map(|v| v.as_bytes()),
        Some(&b"application/x-ndjson"[..]),
        "never text/event-stream"
    );
    assert!(!response.body.contains("data: "), "no SSE framing: {}", response.body);
    assert!(response.body.contains(r#""done":true"#), "{}", response.body);
    for line in response.body.lines().filter(|line| !line.trim().is_empty()) {
        serde_json::from_str::<Value>(line).expect("each line is one whole JSON object");
    }
}

/// **Invariant 8, the auth half.** `/api/version`, `/api/tags`, `/api/ps` and `/api/show` are
/// public; `/api/chat` and `/api/generate` alone require a credential.
#[tokio::test]
async fn the_reads_are_public_and_only_the_generations_require_a_credential() {
    let adapter = RecordingAdapter::answering("hi");
    let rows = Arc::new(Rows::default());
    let state = Arc::new(state_with(adapter, rows, "llama3"));
    let app = app(state, seams());

    for path in ["/api/version", "/api/tags", "/api/ps"] {
        let response = send(&app, get(path, None)).await;
        assert_eq!(response.status, StatusCode::OK, "{path} must be public");
    }
    let show = send(&app, post("/api/show", &json!({ "model": "llama3:latest" }), None)).await;
    assert_eq!(show.status, StatusCode::OK, "/api/show must be public");
    assert_eq!(show.json()["model_info"]["context_length"], json!(8192));

    for path in ["/api/chat", "/api/generate"] {
        let response = send(&app, post(path, &chat_body(false), None)).await;
        assert_eq!(response.status, StatusCode::UNAUTHORIZED, "{path} spends money");
        assert_eq!(
            response.json(),
            json!({ "error": "No credential was presented." }),
            "Ollama's envelope is a bare string"
        );
    }
}

/// **Invariant 5, the Ollama half.** Reasoning travels on `message.thinking`, never in
/// `content` — the field `ollama run` prints as the answer.
#[tokio::test]
async fn reasoning_travels_on_the_thinking_field() {
    let adapter = RecordingAdapter::streaming(vec![
        StreamEvent::Reasoning { delta: "pondering".to_owned() },
        StreamEvent::Text { delta: "answer".to_owned() },
        StreamEvent::Done {
            finish_reason: FinishReason::Stop,
            model: "llama3".to_owned(),
            id: "o1".to_owned(),
            usage: Some(TokenUsage::new(2, 1)),
        },
    ]);
    let rows = Arc::new(Rows::default());
    let state = Arc::new(state_with(adapter, rows, "llama3"));
    let token = bearer(&state);
    let response = send(
        &app(state, seams()),
        post("/api/chat", &chat_body(true), Some(&token)),
    )
    .await;
    assert!(response.body.contains(r#""thinking":"pondering""#), "{}", response.body);
    assert!(
        !response.body.contains(r#""content":"pondering""#),
        "reasoning is not the answer: {}",
        response.body
    );
}

/// A buffered `/api/chat` (`stream: false`) is one object, and it is not wrapped in NDJSON.
#[tokio::test]
async fn the_buffered_spelling_answers_one_object() {
    let adapter = RecordingAdapter::answering("hi");
    let rows = Arc::new(Rows::default());
    let state = Arc::new(state_with(adapter.clone(), rows, "llama3"));
    let token = bearer(&state);
    let response = send(
        &app(state, seams()),
        post("/api/chat", &chat_body(false), Some(&token)),
    )
    .await;
    assert_eq!(response.status, StatusCode::OK);
    assert_eq!(adapter.streams(), 0, "an explicit stream:false opens no stream");
    assert_eq!(response.json()["done"], json!(true));
}

/// The pseudo digest is stable per model: `ollama list` compares it, so a value that changed
/// between requests would look like a re-pull.
#[test]
fn the_pseudo_digest_is_stable_and_64_hex_characters() {
    assert_eq!(pseudo_digest("llama3"), pseudo_digest("llama3"));
    assert_ne!(pseudo_digest("llama3"), pseudo_digest("mistral"));
    assert_eq!(pseudo_digest("llama3").len(), 64);
    assert!(pseudo_digest("llama3").chars().all(|c| c.is_ascii_hexdigit()));
}
