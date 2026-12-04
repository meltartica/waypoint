//! The Ollama surface: request shapes and the NDJSON framer (never SSE).

use bytes::Bytes;
use serde_json::{json, Value};
use wp_proto::ollama;
use wp_types::{ChatResponse, FinishReason, ProviderName, StreamEvent, TokenUsage, ToolCall};

const META: ollama::OllamaMeta<'static> = ollama::OllamaMeta {
    model: "llama3",
    created_at: "2026-01-01T00:00:00Z",
};

fn text_of(bytes: &Bytes) -> String {
    String::from_utf8_lossy(bytes).to_string()
}

fn joined(frames: &[Bytes]) -> String {
    frames.iter().map(text_of).collect()
}

fn response() -> ChatResponse {
    ChatResponse {
        id: "x".into(),
        provider: ProviderName::Groq,
        model: "llama3".into(),
        content: "hi".into(),
        finish_reason: FinishReason::Stop,
        usage: TokenUsage::new(3, 4),
        latency_ms: 2,
        tool_calls: None,
    }
}

#[test]
fn streaming_is_the_default_so_an_absent_stream_means_ndjson() {
    let body = json!({"model": "m", "messages": [{"role": "user", "content": "hi"}]});
    assert_eq!(ollama::parse_chat(&body).unwrap().stream, Some(true));
    let off = json!({"model": "m", "stream": false,
        "messages": [{"role": "user", "content": "hi"}]});
    assert_eq!(ollama::parse_chat(&off).unwrap().stream, Some(false));
}

#[test]
fn options_carry_the_sampling_parameters() {
    let body = json!({"model": "m", "prompt": "hi",
        "options": {"temperature": 0.5, "num_predict": 64, "stop": ["\n"]}});
    let req = ollama::parse_generate(&body).unwrap();
    assert_eq!(req.max_tokens, Some(64));
    assert_eq!(req.temperature, Some(0.5));
    assert_eq!(req.stop, Some(vec!["\n".to_string()]));
    assert_eq!(req.messages.len(), 1);
}

#[test]
fn a_generate_without_a_prompt_is_refused_in_ollama_s_own_envelope() {
    assert_eq!(
        ollama::parse_generate(&json!({"model": "m"})),
        Err("prompt is required.")
    );
    assert_eq!(
        ollama::parse_chat(&json!({"model": "m"})),
        Err("messages must contain at least one entry.")
    );
}

#[test]
fn the_framer_never_emits_sse_framing_anywhere() {
    let events = [
        StreamEvent::Text { delta: "a".into() },
        StreamEvent::Reasoning { delta: "b".into() },
        StreamEvent::ToolResult {
            id: "c".into(),
            name: "search".into(),
            ok: true,
            content: "r".into(),
        },
        StreamEvent::Done {
            finish_reason: FinishReason::Stop,
            model: "llama3".into(),
            id: "x".into(),
            usage: None,
        },
    ];
    let frames = ollama::stream(&events, &META);
    assert!(!frames.is_empty());
    for frame in &frames {
        let text = text_of(frame);
        assert!(!text.contains("data: "), "SSE leaked: {text}");
        assert!(!text.contains("event: "), "SSE leaked: {text}");
        // Exactly one object per line, newline-terminated.
        assert!(text.ends_with("}\n"), "not one NDJSON line: {text:?}");
        assert_eq!(text.trim_end().lines().count(), 1);
        serde_json::from_str::<Value>(text.trim_end()).expect("valid JSON line");
    }
    assert!(text_of(&frames[1]).contains("\"thinking\":\"b\""));
}

#[test]
fn done_true_appears_exactly_once_even_for_a_duplicated_terminal_event() {
    let done = StreamEvent::Done {
        finish_reason: FinishReason::Length,
        model: "llama3".into(),
        id: "x".into(),
        usage: Some(TokenUsage::new(1, 2)),
    };
    let frames = ollama::stream(&[done.clone(), done], &META);
    let all = joined(&frames);
    assert_eq!(all.matches("\"done\":true").count(), 1);
    assert!(all.contains("\"done_reason\":\"length\""));
    assert!(all.contains("\"eval_count\":2"));
}

#[test]
fn a_gateway_tool_result_is_a_tool_message_with_a_waypoint_marker() {
    let frames = ollama::render(
        &StreamEvent::ToolResult {
            id: "c1".into(),
            name: "web_search".into(),
            ok: false,
            content: "nope".into(),
        },
        &META,
    );
    let line: Value = serde_json::from_str(text_of(&frames[0]).trim_end()).unwrap();
    assert_eq!(line["message"]["role"], "tool");
    assert_eq!(line["message"]["tool_name"], "web_search");
    assert_eq!(line["waypoint_tool_result"]["tool_call_id"], "c1");
    assert!(line["message"].get("tool_calls").is_none());
}

#[test]
fn the_buffered_chat_body_drops_ids_and_parses_arguments() {
    let mut r = response();
    r.tool_calls = Some(vec![ToolCall {
        id: "c1".into(),
        name: "search".into(),
        arguments: "{\"q\":\"x\"}".into(),
    }]);
    let body = ollama::render_chat(&r, &META);
    assert_eq!(body["message"]["tool_calls"][0]["function"]["name"], "search");
    assert_eq!(
        body["message"]["tool_calls"][0]["function"]["arguments"]["q"],
        "x"
    );
    // Ollama's tool_calls carry only `function`; there is no id.
    assert!(body["message"]["tool_calls"][0].get("id").is_none());
    assert_eq!(body["total_duration"], 2_000_000);
    assert_eq!(body["done"], true);
}

#[test]
fn a_streamed_generate_answers_with_an_empty_line_then_the_whole_text() {
    let frames = ollama::render_generate_stream(&response(), &META);
    assert_eq!(frames.len(), 2);
    let first: Value = serde_json::from_str(text_of(&frames[0]).trim_end()).unwrap();
    let second: Value = serde_json::from_str(text_of(&frames[1]).trim_end()).unwrap();
    assert_eq!(first["response"], "");
    assert_eq!(first["done"], false);
    assert_eq!(second["response"], "hi");
    assert_eq!(second["done"], true);
}
