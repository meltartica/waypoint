//! The OpenAI Chat Completions surface: request parsing, chunk framing, buffered body.
//!
//! Driven entirely through the public API, because the axum handler will be too.

use bytes::Bytes;
use serde_json::{json, Value};
use wp_proto::openai;
use wp_types::{
    ChatResponse, ContentPart, FinishReason, MessageContent, ProviderName, StreamEvent, TokenUsage,
    ToolCall, ToolChoice, ToolChoiceKeyword,
};

fn meta() -> openai::ChunkMeta<'static> {
    openai::ChunkMeta::new("chatcmpl-1", "gpt-x", 1_700_000_000)
}

fn text_of(bytes: &Bytes) -> String {
    String::from_utf8_lossy(bytes).to_string()
}

/// The JSON payload of the first frame.
fn payload(bytes: &Bytes) -> Value {
    let text = text_of(bytes);
    serde_json::from_str(text.trim_start_matches("data: ").trim()).expect("frame payload is JSON")
}

#[test]
fn an_image_data_url_becomes_an_internal_part_and_a_remote_url_is_dropped() {
    let body = json!({"model": "m", "messages": [{"role": "user", "content": [
        {"type": "text", "text": "look"},
        {"type": "image_url", "image_url": {"url": "data:image/png;base64,AAAA"}},
        {"type": "image_url", "image_url": {"url": "https://example.test/x.png"}},
    ]}]});
    let req = openai::parse_request(&body).unwrap();
    match &req.messages[0].content {
        MessageContent::Parts(parts) => {
            assert_eq!(parts.len(), 2);
            assert_eq!(
                parts[1],
                ContentPart::Image {
                    mime_type: "image/png".into(),
                    data: "AAAA".into()
                }
            );
        }
        other => panic!("expected parts, got {other:?}"),
    }
}

#[test]
fn a_null_content_body_that_only_called_tools_is_legal() {
    let body = json!({"model": "m", "messages": [
        {"role": "assistant", "content": null, "tool_calls": [
            {"id": "c1", "type": "function",
             "function": {"name": "search", "arguments": "{\"q\":\"x\"}"}}
        ]}
    ]});
    let req = openai::parse_request(&body).unwrap();
    assert_eq!(req.messages[0].content, MessageContent::Text(String::new()));
    let calls = req.messages[0].tool_calls.as_ref().unwrap();
    assert_eq!(calls[0].name, "search");
    // Arguments stay the model's own JSON text, not a parsed object.
    assert_eq!(calls[0].arguments, "{\"q\":\"x\"}");
}

#[test]
fn the_tool_choice_union_keeps_the_keyword_form_distinguishable() {
    let kw = openai::parse_request(&json!({"model": "m", "tool_choice": "required",
        "messages": [{"role": "user", "content": "hi"}]}))
    .unwrap();
    assert_eq!(
        kw.tool_choice,
        Some(ToolChoice::Keyword(ToolChoiceKeyword::Required))
    );
    let named = openai::parse_request(&json!({"model": "m", "tool_choice":
        {"type": "function", "function": {"name": "search"}},
        "messages": [{"role": "user", "content": "hi"}]}))
    .unwrap();
    assert_eq!(
        named.tool_choice,
        Some(ToolChoice::Named {
            name: "search".into()
        })
    );
}

#[test]
fn a_missing_model_or_empty_messages_is_a_400_not_a_default() {
    assert_eq!(openai::parse_request(&json!({})), Err("model is required."));
    assert_eq!(
        openai::parse_request(&json!({"model": "m", "messages": []})),
        Err("messages must contain at least one entry.")
    );
    assert_eq!(
        openai::parse_request(&json!({"model": "m", "messages": [{"role": "wizard"}]})),
        Err("messages[].role must be system, user, assistant or tool.")
    );
}

#[test]
fn a_gateway_tool_result_never_produces_a_tool_calls_delta() {
    let ev = StreamEvent::ToolResult {
        id: "call_1".into(),
        name: "web_search".into(),
        ok: true,
        content: "1 result".into(),
    };
    let frames = openai::render_chunk(&ev, &meta());
    assert_eq!(frames.len(), 1);
    let text = text_of(&frames[0]);
    assert!(!text.contains("tool_calls"), "re-reported a call: {text}");
    assert!(text.contains("waypoint_tool_result"));
    assert!(text.contains("\"finish_reason\":null"));
}

#[test]
fn a_client_tool_call_still_streams_arguments_as_fragments() {
    let first = StreamEvent::ToolCall {
        index: 2,
        id: Some("call_1".into()),
        name: Some("search".into()),
        arguments_delta: Some("{\"q\":".into()),
    };
    let text = text_of(&openai::render_chunk(&first, &meta())[0]);
    assert!(text.contains("\"index\":2"));
    assert!(text.contains("\"arguments\":\"{\\\"q\\\":\""));
    let rest = StreamEvent::ToolCall {
        index: 2,
        id: None,
        name: None,
        arguments_delta: Some("\"x\"}".into()),
    };
    // A continuation fragment repeats neither the id nor the name: the client
    // groups by `index` and would otherwise open a second call.
    let frame = payload(&openai::render_chunk(&rest, &meta())[0]);
    let call = &frame["choices"][0]["delta"]["tool_calls"][0];
    assert!(call.get("id").is_none());
    assert!(call["function"].get("name").is_none());
    assert_eq!(call["function"]["arguments"], "\"x\"}");
}

#[test]
fn usage_is_never_its_own_premature_frame_but_rides_the_terminator() {
    let usage = TokenUsage::new(10, 5);
    assert!(openai::render_chunk(&StreamEvent::Usage { usage }, &meta()).is_empty());
    let done = StreamEvent::Done {
        finish_reason: FinishReason::Stop,
        model: "gpt-x".into(),
        id: "chatcmpl-1".into(),
        usage: Some(usage),
    };
    let frames = openai::render_chunk(&done, &meta());
    assert_eq!(frames.len(), 2);
    assert!(text_of(&frames[0]).contains("\"finish_reason\":\"stop\""));
    // The usage-only chunk carries no choices: a client summing deltas must not
    // read it as more answer.
    assert!(text_of(&frames[1]).contains("\"choices\":[]"));
    assert!(text_of(&frames[1]).contains("\"prompt_tokens\":10"));
}

#[test]
fn a_tool_call_turn_reports_the_finish_reason_that_keeps_the_loop_alive() {
    assert_eq!(openai::finish_reason(FinishReason::ToolCalls), "tool_calls");
    assert_eq!(openai::finish_reason(FinishReason::Length), "length");
    assert_eq!(
        openai::finish_reason(FinishReason::ContentFilter),
        "content_filter"
    );
}

fn response() -> ChatResponse {
    ChatResponse {
        id: "abc".into(),
        provider: ProviderName::Deepseek,
        model: "deepseek-v4".into(),
        content: "hello".into(),
        finish_reason: FinishReason::Stop,
        usage: TokenUsage::new(3, 2),
        latency_ms: 412,
        tool_calls: None,
    }
}

#[test]
fn a_buffered_tool_call_turn_reports_null_content_so_no_empty_answer_prints() {
    let mut r = response();
    r.content = String::new();
    r.finish_reason = FinishReason::ToolCalls;
    r.tool_calls = Some(vec![ToolCall {
        id: "c1".into(),
        name: "search".into(),
        arguments: "{\"q\":\"x\"}".into(),
    }]);
    let body = openai::render_response(&r, 1);
    assert_eq!(body["choices"][0]["message"]["content"], Value::Null);
    assert_eq!(body["choices"][0]["message"]["tool_calls"][0]["id"], "c1");
    assert_eq!(body["choices"][0]["finish_reason"], "tool_calls");
}

#[test]
fn buffered_usage_always_reports_the_cache_counter_even_when_it_is_zero() {
    let body = openai::render_response(&response(), 1);
    assert_eq!(body["usage"]["cache_read_input_tokens"], 0);
    assert_eq!(body["usage"]["total_tokens"], 5);
    assert_eq!(body["waypoint"]["provider"], "deepseek");
    assert_eq!(body["waypoint"]["latency_ms"], 412);
    assert!(body["choices"][0]["message"].get("tool_calls").is_none());
}
