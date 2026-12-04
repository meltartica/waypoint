//! The agent loop, end to end, through the real route.
//!
//! A separate module from [super] for the 300-line budget, and the only test here that
//! needs a *sequence* of provider answers rather than one: a tool-using turn is at least
//! two calls with different results.

use super::*;
/// **The loop, end to end.** A request that asks for a gateway tool really runs it: two
/// provider calls, one usage row, one terminator.
///
/// Before this was wired, `run_loop` had no caller outside its own tests: `mcp: true`
/// computed a permission gate and then made a single provider call, so a model asking for
/// `python` produced `finish_reason: tool_calls` with nothing executed and an empty reply.
/// The counters are the proof — `streams() == 2` is the second round and
/// `upstream_attempts == 2` is what the row says about it.
#[tokio::test]
async fn a_tool_asking_turn_runs_the_gateway_tool_and_answers_after_it() {
    let adapter = RecordingAdapter::scripted(vec![
        vec![
            StreamEvent::ToolCall {
                index: 0,
                id: Some("call-1".to_owned()),
                name: Some("python".to_owned()),
                arguments_delta: Some("{\"code\": \"1 + 1\"}".to_owned()),
            },
            StreamEvent::Done {
                finish_reason: FinishReason::ToolCalls,
                model: "gpt-4o".to_owned(),
                id: "resp-1".to_owned(),
                usage: Some(TokenUsage::new(5, 2)),
            },
        ],
        vec![
            StreamEvent::Text { delta: "it is 2".to_owned() },
            StreamEvent::Done {
                finish_reason: FinishReason::Stop,
                model: "gpt-4o".to_owned(),
                id: "resp-2".to_owned(),
                usage: Some(TokenUsage::new(6, 3)),
            },
        ],
    ]);
    let rows = Arc::new(Rows::default());
    let state = Arc::new(state_with(adapter.clone(), rows.clone(), model()));
    let token = bearer(&state);
    let mut body = chat_body(model(), true);
    body["python"] = json!(true);
    let response = send(
        &app(state, seams()),
        post("/v1/chat/completions", &body, Some(&token)),
    )
    .await;

    assert_eq!(response.status, StatusCode::OK, "{}", response.body);
    assert_eq!(adapter.streams(), 2, "the tool round is followed by the answering round");
    assert!(response.body.contains("it is 2"), "the second round's text reaches the client: {}", response.body);
    assert!(
        response.body.contains("waypoint_tool_result"),
        "the executed tool's result is reported: {}",
        response.body
    );
    assert_eq!(
        response.body.matches("data: [DONE]").count(),
        1,
        "one terminator for the whole turn, not one per round: {}",
        response.body
    );
    let recorded = rows.recorded();
    assert_eq!(recorded.len(), 1, "two rounds are still one request the caller made");
    assert_eq!(recorded[0].upstream_attempts, Some(2), "the row says how many rounds ran");
    assert_eq!(recorded[0].outcome.as_deref(), Some("streamed"));
}