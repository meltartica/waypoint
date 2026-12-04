//! **Invariants 3 and 5** for the Anthropic surface: its own error envelope, and reasoning as
//! a `thinking` block.

use super::*;
use crate::routes::public::harness::{
    app, bearer, post, seams, send, state_with, RecordingAdapter, Rows,
};
use axum::http::StatusCode;
use serde_json::{json, Value};
use std::sync::Arc;
use wp_types::{FinishReason, TokenUsage};

fn body(stream: bool) -> Value {
    json!({
        "model": "claude-sonnet-4",
        "max_tokens": 64,
        "messages": [{ "role": "user", "content": "hello" }],
        "stream": stream,
    })
}

/// **Invariant 3, the Anthropic half.** A 429 is `rate_limit_error` inside `{type:"error"}` —
/// never `authentication_error`, which would tell a client to discard a working key, and never
/// `{success:false}`.
#[tokio::test]
async fn a_429_answers_in_the_anthropic_envelope() {
    let adapter = RecordingAdapter::failing(wp_adapters::AdapterError::Upstream {
        provider: wp_types::ProviderName::Anthropic,
        status: 429,
        body: "slow down".to_owned(),
    });
    let rows = Arc::new(Rows::default());
    let state = Arc::new(state_with(adapter, rows, "claude-sonnet-4"));
    let token = bearer(&state);
    let response = send(
        &app(state, seams()),
        post("/v1/messages", &body(false), Some(&token)),
    )
    .await;
    assert_eq!(response.status, StatusCode::TOO_MANY_REQUESTS);
    let payload = response.json();
    assert_eq!(payload["type"], json!("error"));
    assert_eq!(payload["error"]["type"], json!("rate_limit_error"));
    assert!(payload.get("success").is_none());
}

/// **Invariant 5, the Anthropic half.** Reasoning arrives as its own `thinking` block, which is
/// the only place an Anthropic client looks for it, and the stream ends with `message_stop`.
#[tokio::test]
async fn reasoning_arrives_as_a_thinking_block() {
    let adapter = RecordingAdapter::streaming(vec![
        StreamEvent::Reasoning { delta: "weighing".to_owned() },
        StreamEvent::Text { delta: "answer".to_owned() },
        StreamEvent::Done {
            finish_reason: FinishReason::Stop,
            model: "claude-sonnet-4".to_owned(),
            id: "msg-1".to_owned(),
            usage: Some(TokenUsage::new(5, 2)),
        },
    ]);
    let rows = Arc::new(Rows::default());
    let state = Arc::new(state_with(adapter, rows, "claude-sonnet-4"));
    let token = bearer(&state);
    let response = send(
        &app(state, seams()),
        post("/v1/messages", &body(true), Some(&token)),
    )
    .await;
    assert!(response.body.contains("thinking"), "{}", response.body);
    // Exactly one **terminator frame**. Counted on frame boundaries, not on the substring:
    // one `message_stop` frame legitimately spells its own name twice, once on the `event:`
    // line and once as `data.type`, so a `matches("message_stop").count()` reads 2 for a
    // single frame and proves nothing about how many closes a client sees.
    assert_eq!(
        terminators(&response.body),
        1,
        "exactly one terminator frame: {}",
        response.body
    );
}

/// How many `message_stop` frames a body carries.
fn terminators(body: &str) -> usize {
    body.split("\n\n")
        .filter(|frame| frame.starts_with("event: message_stop"))
        .count()
}

/// **Exactly one `message_stop`, even when the upstream yields two terminal events.**
///
/// The adapter's own `done` is not the authority — `wp-proto`'s renderer holds a `closed`
/// latch so the second one produces no bytes, because a second close of an Anthropic
/// client's stream is silent and hides a double-billed turn. Asserted on the wire, which is
/// the only place the duplicate is visible.
#[tokio::test]
async fn a_second_terminal_event_does_not_close_the_stream_twice() {
    let done = StreamEvent::Done {
        finish_reason: FinishReason::Stop,
        model: "claude-sonnet-4".to_owned(),
        id: "msg-2".to_owned(),
        usage: Some(TokenUsage::new(5, 2)),
    };
    let adapter = RecordingAdapter::streaming(vec![
        StreamEvent::Text { delta: "answer".to_owned() },
        done.clone(),
        done,
    ]);
    let rows = Arc::new(Rows::default());
    let state = Arc::new(state_with(adapter, rows, "claude-sonnet-4"));
    let token = bearer(&state);
    let response = send(
        &app(state, seams()),
        post("/v1/messages", &body(true), Some(&token)),
    )
    .await;
    assert_eq!(terminators(&response.body), 1, "{}", response.body);
    assert_eq!(
        response.body.matches("event: message_delta").count(),
        1,
        "the accounting frame is not repeated either: {}",
        response.body
    );
}

/// `count_tokens` is the documented approximation, and it does not contact a provider.
#[tokio::test]
async fn count_tokens_answers_without_contacting_a_provider() {
    let adapter = RecordingAdapter::answering("hi");
    let rows = Arc::new(Rows::default());
    let state = Arc::new(state_with(adapter.clone(), rows.clone(), "claude-sonnet-4"));
    let token = bearer(&state);
    let response = send(
        &app(state, seams()),
        post("/v1/messages/count_tokens", &body(false), Some(&token)),
    )
    .await;
    assert_eq!(response.status, StatusCode::OK);
    assert!(response.json()["input_tokens"].as_u64().is_some());
    assert_eq!(adapter.buffered_calls(), 0);
    assert_eq!(rows.count(), 0, "a count is not a request");
}
