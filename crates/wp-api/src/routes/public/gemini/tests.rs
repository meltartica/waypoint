//! **Invariant 7**: one wildcard handler, and the `:method` suffix is data.
//!
//! Two registrations on the same path would shadow each other, so the surface has one
//! catch-all that splits the segment. These tests drive the real router, because the failure
//! mode is in dispatch, not in the split function.

use super::*;
use crate::routes::public::harness::{
    app, bearer, post, seams, send, state_with, RecordingAdapter, Rows,
};
use axum::http::StatusCode;
use serde_json::Value;
use std::sync::Arc;
use wp_types::{FinishReason, TokenUsage};

fn body() -> Value {
    json!({ "contents": [{ "role": "user", "parts": [{ "text": "hello" }] }] })
}

/// **Invariant 7.** `models/gemini-2.5:streamGenerateContent`, `:generateContent` and
/// `:countTokens` are three behaviours on one prefix.
///
/// The streaming spelling must stream (a shadowed registration answered it from the buffered
/// path), the model id must survive both the `models/` prefix and the suffix, and
/// `:countTokens` must be refused as an unsupported method rather than read as a model id.
#[tokio::test]
async fn one_wildcard_handler_branches_on_the_method_suffix() {
    let adapter = RecordingAdapter::streaming(vec![
        StreamEvent::Text { delta: "hi".to_owned() },
        StreamEvent::Done {
            finish_reason: FinishReason::Stop,
            model: "gemini-2.5".to_owned(),
            id: "g1".to_owned(),
            usage: Some(TokenUsage::new(2, 1)),
        },
    ]);
    let rows = Arc::new(Rows::default());
    let state = Arc::new(state_with(adapter.clone(), rows.clone(), "gemini-2.5"));
    let token = bearer(&state);
    let app = app(state, seams());

    let streamed = send(
        &app,
        post("/v1beta/models/models/gemini-2.5:streamGenerateContent", &body(), Some(&token)),
    )
    .await;
    assert_eq!(streamed.status, StatusCode::OK, "{}", streamed.body);
    assert_eq!(
        streamed.headers.get("content-type").map(|v| v.as_bytes()),
        Some(&b"text/event-stream"[..]),
        "the streaming spelling must stream"
    );
    assert_eq!(adapter.streams(), 1);
    assert_eq!(adapter.buffered_calls(), 0, "a streamed Gemini call is never buffered first");
    assert!(
        streamed.body.contains("gemini-2.5"),
        "the model id survived the segment: {}",
        streamed.body
    );
    assert_eq!(rows.count(), 1, "exactly one usage row");
}

/// The buffered spelling answers one candidate and opens no stream; `:countTokens` is a fourth
/// path on the same prefix and must not be mistaken for a model.
#[tokio::test]
async fn the_buffered_and_count_tokens_spellings_are_distinct() {
    let adapter = RecordingAdapter::answering("hi");
    let rows = Arc::new(Rows::default());
    let state = Arc::new(state_with(adapter.clone(), rows, "gemini-2.5"));
    let token = bearer(&state);
    let app = app(state, seams());

    let buffered = send(
        &app,
        post("/v1beta/models/gemini-2.5:generateContent", &body(), Some(&token)),
    )
    .await;
    assert_eq!(buffered.status, StatusCode::OK);
    assert_eq!(buffered.json()["candidates"][0]["finishReason"], json!("STOP"));
    assert_eq!(adapter.streams(), 0, "the buffered spelling must not open a stream");

    let counted = send(
        &app,
        post("/v1beta/models/gemini-2.5:countTokens", &body(), Some(&token)),
    )
    .await;
    assert_eq!(counted.status, StatusCode::NOT_FOUND);
    assert_eq!(counted.json()["error"]["status"], json!("NOT_FOUND"));
}

/// **Invariant 5, the Gemini half.** Reasoning is a `thought: true` part, which is how a Gemini
/// client separates thinking from the answer.
#[tokio::test]
async fn reasoning_is_a_thought_part() {
    let adapter = RecordingAdapter::streaming(vec![
        StreamEvent::Reasoning { delta: "hmm".to_owned() },
        StreamEvent::Text { delta: "answer".to_owned() },
        StreamEvent::Done {
            finish_reason: FinishReason::Stop,
            model: "gemini-2.5".to_owned(),
            id: "g1".to_owned(),
            usage: Some(TokenUsage::new(2, 1)),
        },
    ]);
    let rows = Arc::new(Rows::default());
    let state = Arc::new(state_with(adapter, rows, "gemini-2.5"));
    let token = bearer(&state);
    let response = send(
        &app(state, seams()),
        post("/v1beta/models/gemini-2.5:streamGenerateContent", &body(), Some(&token)),
    )
    .await;
    assert!(response.body.contains(r#""thought":true"#), "{}", response.body);
    assert!(
        !response.body.contains(r#"{"text":"hmm"}"#),
        "reasoning must not be a plain text part: {}",
        response.body
    );
}

/// **Invariant 3, the Gemini half.** A refusal uses `{error:{code,message,status}}` with the
/// closed vocabulary: `RESOURCE_EXHAUSTED` for a limit, never `invalid_api_key`.
#[tokio::test]
async fn a_refusal_uses_the_gemini_envelope() {
    let adapter = RecordingAdapter::failing(wp_adapters::AdapterError::Upstream {
        provider: wp_types::ProviderName::Google,
        status: 429,
        body: "quota".to_owned(),
    });
    let rows = Arc::new(Rows::default());
    let state = Arc::new(state_with(adapter, rows, "gemini-2.5"));
    let token = bearer(&state);
    let response = send(
        &app(state, seams()),
        post("/v1beta/models/gemini-2.5:generateContent", &body(), Some(&token)),
    )
    .await;
    let payload = response.json();
    assert_eq!(payload["error"]["status"], json!("RESOURCE_EXHAUSTED"));
    assert_eq!(payload["error"]["code"], json!(429));
    assert!(payload.get("success").is_none(), "never the dashboard envelope");
}

/// `?key=` is accepted on this surface alone, because Gemini's own clients put the credential
/// there — and it is last in line behind the two headers.
#[tokio::test]
async fn a_missing_credential_is_an_unauthenticated_gemini_error() {
    let adapter = RecordingAdapter::answering("hi");
    let rows = Arc::new(Rows::default());
    let state = Arc::new(state_with(adapter, rows, "gemini-2.5"));
    let response = send(
        &app(state, seams()),
        post("/v1beta/models/gemini-2.5:generateContent", &body(), None),
    )
    .await;
    assert_eq!(response.status, StatusCode::UNAUTHORIZED);
    assert_eq!(response.json()["error"]["status"], json!("UNAUTHENTICATED"));
}

/// `GET /v1beta/models` is public, like `/v1/models`.
#[tokio::test]
async fn the_gemini_listing_is_public() {
    use crate::routes::public::harness::get;
    let adapter = RecordingAdapter::answering("hi");
    let rows = Arc::new(Rows::default());
    let state = Arc::new(state_with(adapter, rows, "gemini-2.5"));
    let response = send(&app(state, seams()), get("/v1beta/models", None)).await;
    assert_eq!(response.status, StatusCode::OK);
    assert!(response.json()["models"].is_array());
}
