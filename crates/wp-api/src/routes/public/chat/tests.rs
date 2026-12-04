//! The OpenAI surface's invariants, each a test named after the rule it owns.
//!
//! Every test drives the real router through `oneshot` with a recording adapter and a
//! recording row sink, so "did the buffered path run" is a counter and "did the row
//! double-count" is a length — the two assertions `AGENTS.md` §12 says actually prove
//! something.

use std::sync::Arc;

use axum::http::StatusCode;
use serde_json::json;
use wp_adapters::AdapterError;
use wp_stream::Cancellation;
use wp_types::{FinishReason, ProviderName, StreamEvent, TokenUsage};



mod person;
mod r#loop;
mod wire;
use crate::routes::public::harness::{
    app, bearer, chat_body, post, send, seams, seams_with_person, state_with, RecordingAdapter, Rows,
    StubPerson,
};

fn model() -> &'static str {
    "gpt-4o"
}

/// **Invariant 1.** A streamed request makes **zero** buffered adapter calls and writes
/// exactly **one** usage row.
///
/// The bug this encodes: `chat()` was awaited *before* `if (stream)`, so every streamed
/// request ran a complete buffered generation first — billed upstream twice, and both calls
/// wrote a row, so Cost/Usage double-counted. The counters are the proof, not the body.
#[tokio::test]
async fn a_streamed_request_makes_no_buffered_call_and_writes_one_row() {
    let adapter = RecordingAdapter::streaming(vec![StreamEvent::Text { delta: "hi".to_owned() }]);
    let rows = Arc::new(Rows::default());
    let state = Arc::new(state_with(adapter.clone(), rows.clone(), model()));
    let token = bearer(&state);
    let response = send(
        &app(state, seams()),
        post(
            "/v1/chat/completions",
            &chat_body(model(), true),
            Some(&token),
        ),
    )
    .await;

    assert_eq!(response.status, StatusCode::OK);
    assert!(response.body.contains("data: [DONE]"), "SSE terminator: {}", response.body);
    assert_eq!(adapter.buffered_calls(), 0, "the buffered path must not run at all");
    assert_eq!(adapter.streams(), 1, "exactly one stream");
    assert_eq!(rows.count(), 1, "exactly one usage row");
}

/// **Invariant 2, the streamed half.** `ttft_ms` is stamped on the first non-empty text
/// delta — it is the only proof a provider actually streamed.
#[tokio::test]
async fn a_streamed_turn_stamps_ttft_on_the_first_text_delta() {
    let adapter = RecordingAdapter::streaming(vec![
        // Reasoning first: it is NOT text, and a stream that produced only this did not put
        // a token in front of anybody.
        StreamEvent::Reasoning { delta: "thinking".to_owned() },
        StreamEvent::Text { delta: "hi".to_owned() },
        StreamEvent::Usage { usage: TokenUsage::new(4, 1) },
    ]);
    let rows = Arc::new(Rows::default());
    let state = Arc::new(state_with(adapter, rows.clone(), model()));
    let token = bearer(&state);
    let response = send(
        &app(state, seams()),
        post("/v1/chat/completions", &chat_body(model(), true), Some(&token)),
    )
    .await;
    assert_eq!(response.status, StatusCode::OK);
    let recorded = rows.recorded();
    assert_eq!(recorded.len(), 1);
    assert!(recorded[0].ttft_ms.is_some(), "a real stream stamps TTFT");
    assert_eq!(recorded[0].outcome.as_deref(), Some("streamed"));
}

/// **Invariant 2, the buffered half.** A buffered turn leaves `ttft_ms` NULL. Without this
/// half the column proves nothing: a value that is always set is not evidence.
#[tokio::test]
async fn a_buffered_turn_leaves_ttft_null() {
    let adapter = RecordingAdapter::answering("hi");
    let rows = Arc::new(Rows::default());
    let state = Arc::new(state_with(adapter.clone(), rows.clone(), model()));
    let token = bearer(&state);
    let response = send(
        &app(state, seams()),
        post("/v1/chat/completions", &chat_body(model(), false), Some(&token)),
    )
    .await;
    assert_eq!(response.status, StatusCode::OK);
    assert_eq!(adapter.streams(), 0, "a buffered request opens no stream");
    let recorded = rows.recorded();
    assert_eq!(recorded.len(), 1);
    assert_eq!(recorded[0].ttft_ms, None, "the buffered fallback has no first delta");
    assert_eq!(recorded[0].outcome.as_deref(), Some("buffered"));
}

/// **Invariant 3, the OpenAI half.** A provider failure keeps the status the provider gave
/// and is labelled from it, never `{success:false}`.
#[tokio::test]
async fn a_provider_failure_answers_in_the_openai_envelope() {
    let adapter = RecordingAdapter::failing(AdapterError::Upstream {
        provider: ProviderName::Openai,
        status: 429,
        body: "slow down".to_owned(),
    });
    let rows = Arc::new(Rows::default());
    let state = Arc::new(state_with(adapter, rows.clone(), model()));
    let token = bearer(&state);
    let response = send(
        &app(state, seams()),
        post("/v1/chat/completions", &chat_body(model(), false), Some(&token)),
    )
    .await;

    assert_eq!(response.status, StatusCode::TOO_MANY_REQUESTS, "the provider's status is kept");
    let body = response.json();
    assert!(body.get("success").is_none(), "never the dashboard envelope");
    assert_eq!(body["error"]["type"], json!("rate_limit_error"));
    assert_eq!(body["error"]["code"], json!("provider_error"), "a 429 is never an auth error");
    assert_eq!(rows.recorded().len(), 1, "a failed attempt still writes one row");
}

/// **Invariant 4.** A request whose client is already gone contacts nobody and records
/// `client_abort` / **499**.
///
/// The cancellation flag arrives on the request, which is the only way to be pre-cancelled
/// inside a `oneshot` — and it is also how a real disconnect reaches the handler.
#[tokio::test]
async fn a_pre_cancelled_request_contacts_nobody_and_records_a_499() {
    let adapter = RecordingAdapter::answering("hi");
    let rows = Arc::new(Rows::default());
    let state = Arc::new(state_with(adapter.clone(), rows.clone(), model()));
    let token = bearer(&state);
    let app = app(state, seams());
    let cancellation = Cancellation::new();
    cancellation.cancel();
    let request = post("/v1/chat/completions", &chat_body(model(), false), Some(&token));
    let (mut parts, body) = request.into_parts();
    parts.extensions.insert(cancellation);
    let response = send(&app, axum::extract::Request::from_parts(parts, body)).await;

    assert_eq!(response.status, 499, "a cancelled request is 499, not 502");
    assert_eq!(adapter.buffered_calls(), 0, "nobody was contacted");
    assert_eq!(adapter.streams(), 0);
    let recorded = rows.recorded();
    assert_eq!(recorded.len(), 1);
    assert_eq!(recorded[0].outcome.as_deref(), Some("client_abort"));
    assert_eq!(recorded[0].status_code, Some(499));
}

/// **Invariant 5, the OpenAI half.** Reasoning is mapped, and it is NOT the answer text: a
/// client that did not ask for reasoning renders `delta.reasoning_content`, not `content`.
#[tokio::test]
async fn reasoning_is_mapped_to_its_own_delta_on_the_openai_surface() {
    let adapter = RecordingAdapter::streaming(vec![
        StreamEvent::Reasoning { delta: "consider this".to_owned() },
        StreamEvent::Text { delta: "answer".to_owned() },
    ]);
    let rows = Arc::new(Rows::default());
    let state = Arc::new(state_with(adapter, rows, model()));
    let token = bearer(&state);
    let response = send(
        &app(state, seams()),
        post("/v1/chat/completions", &chat_body(model(), true), Some(&token)),
    )
    .await;
    assert!(response.body.contains("reasoning_content"), "{}", response.body);
    assert!(
        !response.body.contains(r#""content":"consider this""#),
        "reasoning must never be folded into the answer: {}",
        response.body
    );
}

/// **Invariant 14.** A `direct: true` quick answer ends the turn in this route's own
/// envelope, with zero usage and `waypoint.provider: "quick-answer"`, and **before** any
/// attachment is ingested — so a canned answer never pays for extraction or a vision call.
#[tokio::test]
async fn a_direct_quick_answer_makes_no_provider_call_and_ingests_nothing() {
    let adapter = RecordingAdapter::answering("model text that must not appear");
    let rows = Arc::new(Rows::default());
    let state = Arc::new(state_with(adapter.clone(), rows.clone(), model()));
    let token = bearer(&state);
    // An attachment that cannot be ingested: if ingest ran, this request would fail.
    let mut body = chat_body(model(), false);
    body["attachments"] = json!([{ "name": "broken.pdf", "data": "@@not-base64@@" }]);
    let response = send(
        &app(state, seams_with_person(StubPerson::with_direct("qa-1", "canned answer"))),
        post("/v1/chat/completions", &body, Some(&token)),
    )
    .await;

    assert_eq!(response.status, StatusCode::OK, "{}", response.body);
    let body = response.json();
    assert_eq!(body["choices"][0]["message"]["content"], json!("canned answer"));
    assert_eq!(body["usage"]["total_tokens"], json!(0));
    assert_eq!(body["waypoint"]["provider"], json!("quick-answer"));
    assert_eq!(adapter.buffered_calls(), 0, "no model answered this");
    assert_eq!(adapter.streams(), 0);
    assert_eq!(rows.count(), 0, "a quick answer bills nothing");
}

/// **Invariant 15.** An ingest error fails the whole request. A request the user thinks
/// carried a file but did not is the worst outcome available.
#[tokio::test]
async fn an_ingest_error_fails_the_request_before_any_provider_call() {
    let adapter = RecordingAdapter::answering("must not be reached");
    let rows = Arc::new(Rows::default());
    let state = Arc::new(state_with(adapter.clone(), rows.clone(), model()));
    let token = bearer(&state);
    let mut body = chat_body(model(), false);
    body["attachments"] = json!([{ "name": "quotes.txt", "data": "@@@@" }]);
    let response = send(
        &app(state, seams()),
        post("/v1/chat/completions", &body, Some(&token)),
    )
    .await;

    assert_eq!(response.status, StatusCode::BAD_REQUEST);
    let body = response.json();
    assert_eq!(body["error"]["type"], json!("invalid_request_error"));
    assert!(
        body["error"]["message"].as_str().unwrap_or_default().contains("quotes.txt"),
        "the refusal names the file: {body}"
    );
    assert_eq!(adapter.buffered_calls(), 0, "the provider was never contacted");
}

/// **Invariant 12.** A streaming response carries `X-Accel-Buffering: no` and
/// `Cache-Control: no-cache`, and **never** `Connection` — it is hop-by-hop, and setting it
/// at the origin made nginx report "upstream prematurely closed connection".
#[tokio::test]
async fn a_streaming_response_sets_the_proxy_safe_headers_and_never_connection() {
    let adapter = RecordingAdapter::streaming(vec![StreamEvent::Text { delta: "hi".to_owned() }]);
    let rows = Arc::new(Rows::default());
    let state = Arc::new(state_with(adapter, rows, model()));
    let token = bearer(&state);
    let response = send(
        &app(state, seams()),
        post("/v1/chat/completions", &chat_body(model(), true), Some(&token)),
    )
    .await;
    assert_eq!(
        response.headers.get("x-accel-buffering").map(|v| v.as_bytes()),
        Some(&b"no"[..])
    );
    assert_eq!(
        response.headers.get("cache-control").map(|v| v.as_bytes()),
        Some(&b"no-cache"[..])
    );
    assert!(response.headers.get("connection").is_none(), "hop-by-hop, never at the origin");
    assert_eq!(
        response.headers.get("content-type").map(|v| v.as_bytes()),
        Some(&b"text/event-stream"[..])
    );
}
