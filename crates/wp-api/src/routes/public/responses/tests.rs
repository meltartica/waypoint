//! **Invariants 3 and 5** for the Responses surface: the OpenAI error envelope (that is what a
//! Codex client parses) and reasoning on its own summary channel.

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
        "model": "gpt-4o",
        "input": [{ "role": "user", "content": "hello" }],
        "stream": stream,
    })
}

/// **Invariant 5, the Responses half.** Reasoning arrives on
/// `response.reasoning_summary_text.delta` and is never folded into `output_text`.
#[tokio::test]
async fn reasoning_uses_the_summary_channel() {
    let adapter = RecordingAdapter::streaming(vec![
        StreamEvent::Reasoning { delta: "mulling".to_owned() },
        StreamEvent::Text { delta: "answer".to_owned() },
        StreamEvent::Done {
            finish_reason: FinishReason::Stop,
            model: "gpt-4o".to_owned(),
            id: "resp-1".to_owned(),
            usage: Some(TokenUsage::new(4, 2)),
        },
    ]);
    let rows = Arc::new(Rows::default());
    let state = Arc::new(state_with(adapter, rows, "gpt-4o"));
    let token = bearer(&state);
    let response = send(&app(state, seams()), post("/v1/responses", &body(true), Some(&token))).await;
    assert_eq!(response.status, StatusCode::OK);
    assert!(
        response.body.contains("response.reasoning_summary_text.delta"),
        "{}",
        response.body
    );
    assert!(
        !response.body.contains(r#"output_text.delta","delta":"mulling"#),
        "reasoning must not be the answer: {}",
        response.body
    );
}

/// **Invariant 3, the Responses half.** The surface answers in the OpenAI envelope: a Codex
/// client parses `{error:{message,type,param,code}}` and nothing else.
#[tokio::test]
async fn a_refusal_uses_the_openai_envelope() {
    let adapter = RecordingAdapter::failing(wp_adapters::AdapterError::decode(
        wp_types::ProviderName::Openai,
        "unreadable",
    ));
    let rows = Arc::new(Rows::default());
    let state = Arc::new(state_with(adapter, rows, "gpt-4o"));
    let token = bearer(&state);
    let response = send(&app(state, seams()), post("/v1/responses", &body(false), Some(&token))).await;
    let payload = response.json();
    assert!(payload["error"]["message"].is_string());
    assert_eq!(payload["error"]["type"], json!("api_error"));
    assert!(payload.get("success").is_none());
}

/// A streamed response opens with `response.created`, which is the frame a client keys its
/// assistant message off.
#[tokio::test]
async fn a_stream_opens_with_response_created() {
    let adapter = RecordingAdapter::streaming(vec![StreamEvent::Text { delta: "hi".to_owned() }]);
    let rows = Arc::new(Rows::default());
    let state = Arc::new(state_with(adapter, rows, "gpt-4o"));
    let token = bearer(&state);
    let response = send(&app(state, seams()), post("/v1/responses", &body(true), Some(&token))).await;
    assert!(response.body.contains("response.created"), "{}", response.body);
}
