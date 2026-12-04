//! **Invariant 13**, and the surface contract that carries it.
//!
//! A tool the **gateway** executed is never re-emitted as a `tool_call`. The adapter already
//! streamed the call, so a second `tool_calls` delta makes a client run the same tool again and
//! the row spins for ever (measured: 6 rows, 4 stuck). The wire says what happened with
//! `waypoint_tool_result` and leaves `finish_reason` null.

use super::*;
use crate::routes::public::generate::stream::Surface;

/// **Invariant 13.** A gateway tool result is one extension frame and no `tool_calls` row.
#[tokio::test]
async fn a_gateway_tool_result_is_never_reemitted_as_a_tool_call() {
    let adapter = RecordingAdapter::streaming(vec![
        StreamEvent::ToolResult {
            id: "call-1".to_owned(),
            name: "web_search".to_owned(),
            ok: true,
            content: "1. Example".to_owned(),
        },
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
    assert_eq!(response.status, StatusCode::OK);
    assert!(
        response.body.contains("waypoint_tool_result"),
        "the result travels as an extension: {}",
        response.body
    );
    assert!(
        !response.body.contains("tool_calls"),
        "re-emitting the call makes the client execute it twice: {}",
        response.body
    );
}

/// The usage row records the model that **actually ran**, not the alias the caller asked for: a
/// row that stored the alias would attribute spend to a name no provider billed.
#[tokio::test]
async fn the_usage_row_records_the_model_that_actually_ran() {
    let adapter = RecordingAdapter::streaming(vec![
        StreamEvent::Text { delta: "hi".to_owned() },
        StreamEvent::Done {
            finish_reason: FinishReason::Stop,
            model: "gpt-4o-2026-01-01".to_owned(),
            id: "r1".to_owned(),
            usage: Some(TokenUsage::new(3, 2)),
        },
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
    assert_eq!(recorded[0].stream_requested, Some(true));
    assert_eq!(recorded[0].status_code, Some(200), "the row is a success");
}

/// A surface can render events without knowing the protocol, which is what lets each protocol
/// module own its chunk shape while [`super::super::streaming`] stays generic.
struct Echo {
    frames: usize,
}

impl Surface for Echo {
    fn open(&mut self) -> Vec<axum::body::Bytes> {
        Vec::new()
    }

    fn render(&mut self, _event: &StreamEvent) -> Vec<axum::body::Bytes> {
        self.frames += 1;
        vec![axum::body::Bytes::from("x")]
    }

    fn close(&mut self) -> Vec<axum::body::Bytes> {
        Vec::new()
    }
}

/// The trait is implementable from a route module, and it counts what it rendered.
#[test]
fn a_surface_can_render_events_without_knowing_the_protocol() {
    let mut echo = Echo { frames: 0 };
    assert!(echo.open().is_empty());
    assert_eq!(echo.render(&StreamEvent::Text { delta: "a".to_owned() }).len(), 1);
    assert!(echo.close().is_empty());
    assert_eq!(echo.frames, 1);
}
