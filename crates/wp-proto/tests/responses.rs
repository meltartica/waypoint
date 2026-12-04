//! The OpenAI Responses surface: request parsing, event framing, buffered `response`.

use bytes::Bytes;
use serde_json::{json, Value};
use wp_proto::responses;
use wp_types::{
    ChatResponse, FinishReason, MessageContent, MessageRole, ProviderName, StreamEvent, TokenUsage,
    ToolCall,
};

fn text_of(bytes: &Bytes) -> String {
    String::from_utf8_lossy(bytes).to_string()
}

fn joined(frames: &[Bytes]) -> String {
    frames.iter().map(text_of).collect()
}

#[test]
fn a_replayed_call_and_its_output_rejoin_by_call_id() {
    let body = json!({"model": "m", "input": [
        {"type": "message", "role": "user", "content": "search please"},
        {"type": "function_call", "call_id": "c1", "name": "search",
         "arguments": "{\"q\":\"x\"}"},
        {"type": "function_call_output", "call_id": "c1", "output": "42"},
    ]});
    let req = responses::parse_request(&body).unwrap();
    assert_eq!(req.messages.len(), 3);
    assert_eq!(req.messages[1].tool_calls.as_ref().unwrap()[0].id, "c1");
    assert_eq!(req.messages[2].role, MessageRole::Tool);
    assert_eq!(req.messages[2].tool_call_id.as_deref(), Some("c1"));
    assert_eq!(req.messages[2].content, MessageContent::Text("42".into()));
}

#[test]
fn instructions_become_the_leading_system_turn() {
    let body = json!({"model": "m", "instructions": "be terse", "input": "hi"});
    let req = responses::parse_request(&body).unwrap();
    assert_eq!(req.messages[0].role, MessageRole::System);
    assert_eq!(req.messages[1].role, MessageRole::User);
}

#[test]
fn a_flat_function_tool_is_read_and_a_nested_one_is_not_offered() {
    let flat = responses::parse_request(&json!({"model": "m", "input": "hi", "tools": [
        {"type": "function", "name": "search", "parameters": {"type": "object"}}
    ]}))
    .unwrap();
    assert_eq!(flat.tools.as_ref().unwrap()[0].name, "search");
    let nested = responses::parse_request(&json!({"model": "m", "input": "hi", "tools": [
        {"type": "function", "function": {"name": "search"}}
    ]}))
    .unwrap();
    // The nested Chat shape would become a tool with NO name: a model offered a
    // tool it cannot call, which looks like the model declining.
    assert!(nested.tools.is_none());
}

#[test]
fn an_unmodelled_item_type_is_skipped_not_fatal() {
    let body = json!({"model": "m", "input": [
        {"type": "reasoning", "summary": []},
        {"type": "message", "role": "user", "content": "hi"},
    ]});
    let req = responses::parse_request(&body).unwrap();
    assert_eq!(req.messages.len(), 1);
}

#[test]
fn tool_choice_is_downgraded_per_path_because_required_breaks_chat_endpoints() {
    use wp_types::{ToolChoice, ToolChoiceKeyword};
    let required = Some(ToolChoice::Keyword(ToolChoiceKeyword::Required));
    assert_eq!(
        responses::buffered_tool_choice(required.clone()),
        Some(ToolChoice::Keyword(ToolChoiceKeyword::Auto))
    );
    // Streaming forwards only "none"; anything else is dropped, not failed.
    assert_eq!(responses::streaming_tool_choice(required), None);
    assert_eq!(
        responses::streaming_tool_choice(Some(ToolChoice::Keyword(ToolChoiceKeyword::None))),
        Some(ToolChoice::Keyword(ToolChoiceKeyword::None))
    );
}

#[test]
fn completed_is_emitted_once_and_carries_the_assembled_text() {
    let done = StreamEvent::Done {
        finish_reason: FinishReason::Stop,
        model: "gpt-x".into(),
        id: "resp_1".into(),
        usage: None,
    };
    let mut r = responses::Renderer::new("resp_1", "gpt-x", 1);
    let frames = r.stream(&[
        StreamEvent::Text { delta: "he".into() },
        StreamEvent::Text { delta: "llo".into() },
        done.clone(),
        done,
    ]);
    let all = joined(&frames);
    assert_eq!(all.matches("event: response.completed").count(), 1);
    assert!(all.contains("\"output_text\":\"hello\""));
    assert!(frames[0]
        .as_ref()
        .starts_with(b"event: response.created\n"));
}

#[test]
fn a_streamed_tool_result_is_a_gateway_event_not_a_function_call() {
    let mut r = responses::Renderer::new("resp_1", "gpt-x", 1);
    let frames = r.stream(&[StreamEvent::ToolResult {
        id: "c1".into(),
        name: "web_search".into(),
        ok: true,
        content: "42".into(),
    }]);
    let all = joined(&frames);
    assert!(all.contains("event: response.waypoint_tool_result"));
    assert!(!all.contains("function_call"));
}

#[test]
fn the_buffered_body_puts_function_calls_before_the_message() {
    let r = ChatResponse {
        id: "abc".into(),
        provider: ProviderName::Codex,
        model: "gpt-x".into(),
        content: "done".into(),
        finish_reason: FinishReason::ToolCalls,
        usage: TokenUsage::new(2, 3),
        latency_ms: 9,
        tool_calls: Some(vec![ToolCall {
            id: "c1".into(),
            name: "search".into(),
            arguments: "{\"q\":\"x\"}".into(),
        }]),
    };
    let body = responses::render_response(&r, 7, &json!({"instructions": "be terse"}));
    assert_eq!(body["id"], "resp_abc");
    assert_eq!(body["output"][0]["type"], "function_call");
    assert_eq!(body["output"][0]["id"], "fc_c1");
    assert_eq!(body["output"][1]["type"], "message");
    assert_eq!(body["instructions"], "be terse");
    assert_eq!(body["tool_choice"], "auto");
    assert_eq!(body["usage"]["input_tokens_details"]["cached_tokens"], 0);
    assert_eq!(body["error"], Value::Null);
}
