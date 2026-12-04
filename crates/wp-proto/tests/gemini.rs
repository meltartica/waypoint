//! The native Gemini surface: the `:method` split, thought parts, buffered candidate.

use bytes::Bytes;
use serde_json::json;
use wp_proto::gemini;
use wp_types::{ChatResponse, FinishReason, ProviderName, StreamEvent, TokenUsage, ToolCall};

fn text_of(bytes: &Bytes) -> String {
    String::from_utf8_lossy(bytes).to_string()
}

#[test]
fn both_model_spellings_resolve_to_the_bare_id() {
    let parsed = gemini::parse_path("models/gemini-2.5-pro:generateContent").unwrap();
    assert_eq!(parsed.model, "gemini-2.5-pro");
    assert_eq!(parsed.method, gemini::Method::GenerateContent);
    assert_eq!(
        gemini::parse_path("gemini-2.5-pro:generateContent").unwrap().model,
        "gemini-2.5-pro"
    );
}

#[test]
fn the_streaming_suffix_wins_and_never_reads_as_buffered() {
    let parsed = gemini::parse_path("models/gemini-2.5-pro:streamGenerateContent").unwrap();
    assert_eq!(parsed.method, gemini::Method::StreamGenerateContent);
    assert_eq!(parsed.model, "gemini-2.5-pro");
}

#[test]
fn an_unknown_method_is_a_404_not_a_weird_model_id() {
    assert_eq!(
        gemini::parse_path("models/gemini-2.5-pro:countTokens"),
        Err("Unsupported method.")
    );
    assert_eq!(
        gemini::parse_path("models/gemini-2.5-pro"),
        Err("Unsupported method.")
    );
}

#[test]
fn only_the_final_suffix_is_stripped_from_an_id_that_contains_a_colon() {
    assert_eq!(
        gemini::parse_path("models/vendor:tag:generateContent").unwrap().model,
        "vendor:tag"
    );
    assert_eq!(gemini::model_of("a/b/c:generateContent"), "c");
}

#[test]
fn a_thought_part_is_flagged_and_a_text_part_is_not() {
    let mut r = gemini::Renderer::new("gemini-2.5-pro");
    let frames = r.stream(&[
        StreamEvent::Reasoning {
            delta: "hmm".into(),
        },
        StreamEvent::Text {
            delta: "answer".into(),
        },
    ]);
    assert!(text_of(&frames[0]).contains("\"thought\":true"));
    assert!(!text_of(&frames[1]).contains("thought"));
    assert!(text_of(&frames[1]).contains("\"text\":\"answer\""));
}

#[test]
fn a_nameless_call_fragment_emits_nothing_because_function_call_arrives_whole() {
    let mut r = gemini::Renderer::new("gemini-2.5-pro");
    assert!(r
        .push(&StreamEvent::ToolCall {
            index: 0,
            id: None,
            name: None,
            arguments_delta: Some("{\"q\":".into()),
        })
        .is_empty());
}

#[test]
fn a_gateway_tool_result_is_a_function_response_marked_waypoint() {
    let mut r = gemini::Renderer::new("gemini-2.5-pro");
    let frames = r.stream(&[StreamEvent::ToolResult {
        id: "c1".into(),
        name: "web_search".into(),
        ok: true,
        content: "42".into(),
    }]);
    let text = text_of(&frames[0]);
    assert!(text.contains("functionResponse"));
    assert!(text.contains("\"waypoint\":true"));
    assert!(text.contains("\"role\":\"user\""));
    assert!(!text.contains("functionCall"));
}

#[test]
fn the_done_frame_is_emitted_once_with_its_finish_reason_and_usage() {
    let done = StreamEvent::Done {
        finish_reason: FinishReason::Length,
        model: "gemini-2.5-pro".into(),
        id: "x".into(),
        usage: Some(TokenUsage::new(5, 6)),
    };
    let mut r = gemini::Renderer::new("gemini-2.5-pro");
    let frames = r.stream(&[done.clone(), done]);
    assert_eq!(frames.len(), 1);
    let text = text_of(&frames[0]);
    assert!(text.contains("\"finishReason\":\"MAX_TOKENS\""));
    assert!(text.contains("\"totalTokenCount\":11"));
    assert!(text.contains("\"modelVersion\":\"gemini-2.5-pro\""));
}

#[test]
fn the_buffered_candidate_keeps_an_empty_text_part_and_reports_stop_for_a_call() {
    let r = ChatResponse {
        id: "x".into(),
        provider: ProviderName::Google,
        model: "gemini-2.5-pro".into(),
        content: String::new(),
        finish_reason: FinishReason::ToolCalls,
        usage: TokenUsage::new(1, 2),
        latency_ms: 3,
        tool_calls: Some(vec![ToolCall {
            id: "c1".into(),
            name: "search".into(),
            arguments: "{}".into(),
        }]),
    };
    let body = gemini::render_response(&r);
    assert_eq!(body["candidates"][0]["content"]["parts"].as_array().unwrap().len(), 1);
    assert_eq!(
        body["candidates"][0]["content"]["parts"][0]["functionCall"]["name"],
        "search"
    );
    // This protocol has no tool-use finish reason; inventing one is rejected.
    assert_eq!(body["candidates"][0]["finishReason"], "STOP");
    assert!(body["usageMetadata"].get("cachedContentTokenCount").is_none());
    assert_eq!(body["candidates"][0]["content"]["role"], "model");
    assert_eq!(json!(body["modelVersion"]), json!("gemini-2.5-pro"));
}
