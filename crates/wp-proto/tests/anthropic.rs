//! The Anthropic Messages surface: the streaming state machine and the buffered `Message`.
//!
//! Every assertion here is about block ORDER, because that is what a client reads:
//! a block started out of order, or closed twice, is a stream Claude Code renders
//! as an error or drops silently.

use bytes::Bytes;
use serde_json::{json, Value};
use wp_proto::anthropic;
use wp_types::{ChatResponse, FinishReason, ProviderName, StreamEvent, TokenUsage, ToolCall};

fn text_of(bytes: &Bytes) -> String {
    String::from_utf8_lossy(bytes).to_string()
}

/// The `event:` names of a frame sequence, in order.
fn events_of(frames: &[Bytes]) -> Vec<String> {
    frames
        .iter()
        .map(|f| {
            let s = text_of(f);
            s.strip_prefix("event: ")
                .and_then(|rest| rest.split('\n').next())
                .unwrap_or_default()
                .to_owned()
        })
        .collect()
}

#[test]
fn message_stop_is_emitted_exactly_once_even_when_done_arrives_twice() {
    let done = StreamEvent::Done {
        finish_reason: FinishReason::Stop,
        model: "claude".into(),
        id: "msg_1".into(),
        usage: Some(TokenUsage::new(4, 2)),
    };
    let mut r = anthropic::Renderer::new("msg_1", "claude");
    let events = events_of(&r.stream(&[StreamEvent::Text { delta: "hi".into() }, done.clone(), done]));
    assert_eq!(events.iter().filter(|e| *e == "message_stop").count(), 1);
    assert_eq!(events.iter().filter(|e| *e == "message_delta").count(), 1);
    assert_eq!(events.first().map(String::as_str), Some("message_start"));
    assert_eq!(events.last().map(String::as_str), Some("message_stop"));
}

#[test]
fn thinking_closes_before_the_first_text_block_starts() {
    let mut r = anthropic::Renderer::new("msg_1", "claude");
    let frames = r.stream(&[
        StreamEvent::Reasoning {
            delta: "hmm".into(),
        },
        StreamEvent::Text {
            delta: "answer".into(),
        },
    ]);
    assert_eq!(
        events_of(&frames),
        [
            "message_start",
            "content_block_start",
            "content_block_delta",
            "content_block_stop",
            "content_block_start",
            "content_block_delta",
        ]
    );
    // Thinking is block 0 and text block 1: they cannot share a block.
    assert!(text_of(&frames[1]).contains("\"type\":\"thinking\""));
    assert!(text_of(&frames[4]).contains("\"index\":1"));
}

#[test]
fn a_gateway_tool_result_never_opens_a_tool_use_block() {
    let mut r = anthropic::Renderer::new("msg_1", "claude");
    let frames = r.stream(&[StreamEvent::ToolResult {
        id: "c1".into(),
        name: "web_search".into(),
        ok: false,
        content: String::new(),
    }]);
    let joined = frames.iter().map(text_of).collect::<String>();
    assert!(!joined.contains("tool_use"));
    assert!(joined.contains("[waypoint: web_search failed]"));
}

#[test]
fn a_client_tool_call_opens_one_block_and_fragments_into_it() {
    let mut r = anthropic::Renderer::new("msg_1", "claude");
    let frames = r.stream(&[
        StreamEvent::ToolCall {
            index: 0,
            id: Some("toolu_9".into()),
            name: Some("search".into()),
            arguments_delta: Some("{\"q\":".into()),
        },
        StreamEvent::ToolCall {
            index: 0,
            id: None,
            name: None,
            arguments_delta: Some("\"x\"}".into()),
        },
        StreamEvent::Done {
            finish_reason: FinishReason::ToolCalls,
            model: "claude".into(),
            id: "msg_1".into(),
            usage: None,
        },
    ]);
    let events = events_of(&frames);
    assert_eq!(events.iter().filter(|e| *e == "content_block_start").count(), 1);
    let joined = frames.iter().map(text_of).collect::<String>();
    assert!(joined.contains("\"partial_json\":\"{\\\"q\\\":\""));
    assert!(joined.contains("\"stop_reason\":\"tool_use\""));
}

#[test]
fn the_buffered_message_declares_every_nullable_field() {
    let r = ChatResponse {
        id: "msg_1".into(),
        provider: ProviderName::Anthropic,
        model: "claude".into(),
        content: "hi".into(),
        finish_reason: FinishReason::Length,
        usage: TokenUsage::new(1, 2),
        latency_ms: 5,
        tool_calls: Some(vec![ToolCall {
            id: "c1".into(),
            name: "search".into(),
            arguments: "not json".into(),
        }]),
    };
    let body = anthropic::render_message(&r);
    let object = body.as_object().expect("message is an object");
    for field in ["stop_sequence", "stop_details", "container"] {
        // Declared and null, not absent: a strict SDK distinguishes the two.
        assert!(object.contains_key(field), "{field} must be declared");
        assert_eq!(body[field], Value::Null, "{field} must be an explicit null");
    }
    assert_eq!(object.len(), 10, "the Message shape has ten fields");
    let usage = body["usage"].as_object().expect("usage is an object");
    for field in [
        "cache_creation",
        "cache_creation_input_tokens",
        "cache_read_input_tokens",
        "inference_geo",
        "output_tokens_details",
        "server_tool_use",
        "service_tier",
    ] {
        assert!(usage.contains_key(field), "usage.{field} must be declared");
        assert_eq!(body["usage"][field], Value::Null, "usage.{field} is null");
    }
    assert_eq!(usage.len(), 9, "the Usage shape has nine fields");
    // A tool call decides `tool_use`, and unparseable arguments become `{}`.
    assert_eq!(body["stop_reason"], "tool_use");
    assert_eq!(body["content"][1]["input"], json!({}));
}

#[test]
fn a_length_finish_is_max_tokens_when_buffered() {
    let mut r = ChatResponse {
        id: "msg_2".into(),
        provider: ProviderName::Anthropic,
        model: "claude".into(),
        content: "cut".into(),
        finish_reason: FinishReason::Length,
        usage: TokenUsage::new(1, 2),
        latency_ms: 5,
        tool_calls: None,
    };
    assert_eq!(anthropic::render_message(&r)["stop_reason"], "max_tokens");
    r.finish_reason = FinishReason::ContentFilter;
    assert_eq!(anthropic::render_message(&r)["stop_reason"], "refusal");
}

#[test]
fn a_body_without_max_tokens_is_refused_rather_than_defaulted() {
    let err = anthropic::parse_request(&json!({"model": "claude",
        "messages": [{"role": "user", "content": "hi"}]}))
    .unwrap_err();
    assert_eq!(err, "model and max_tokens (integer) are required.");
}

#[test]
fn tool_results_inside_a_user_turn_become_their_own_tool_messages() {
    let req = anthropic::parse_request(&json!({
        "model": "claude",
        "max_tokens": 64,
        "system": "be terse",
        "messages": [
            {"role": "assistant", "content": [
                {"type": "text", "text": "searching"},
                {"type": "tool_use", "id": "toolu_1", "name": "search", "input": {"q": "x"}}
            ]},
            {"role": "user", "content": [
                {"type": "tool_result", "tool_use_id": "toolu_1", "content": "42"}
            ]}
        ]
    }))
    .unwrap();
    assert_eq!(req.max_tokens, Some(64));
    assert_eq!(req.messages.len(), 3);
    assert_eq!(req.messages[0].role, wp_types::MessageRole::System);
    assert_eq!(req.messages[1].tool_calls.as_ref().unwrap()[0].id, "toolu_1");
    assert_eq!(req.messages[2].role, wp_types::MessageRole::Tool);
    assert_eq!(req.messages[2].tool_call_id.as_deref(), Some("toolu_1"));
}
