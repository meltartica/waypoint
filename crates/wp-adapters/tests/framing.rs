//! The pure parsers: SSE/NDJSON framing, the catalogue reader, and the Chat-Completions
//! mapping.
//!
//! Moved out of the source files' `#[cfg(test)]` modules when those files crossed the
//! 300-line budget (`docs/rust-porting-guide.md` §2). They assert the same rules; the only
//! change is that they now reach the functions through the public API, which is a better
//! test anyway.

use serde_json::json;

use wp_adapters::http::sse::{
    payload_json, single_document, LineParser, SseParser,
};
use wp_adapters::providers::compat;
use wp_adapters::spec::{catalogue_ids, is_disabled, is_sentinel, parse_catalogue, DiscoveryKind};
use wp_types::{
    ChatRequest, FinishReason, Message, MessageContent, MessageRole, StreamEvent, ToolCall,
};

/// The parser must not wait for the whole body: one frame out as soon as one frame is in,
/// which is what makes the first token arrive first.
#[test]
fn a_frame_is_returned_as_soon_as_it_is_complete() {
    let mut parser = SseParser::new();
    assert!(parser.push(b"data: {\"a\":").is_empty());
    assert!(parser.push(b"1}").is_empty());
    let events = parser.push(b"\n\n");
    assert_eq!(events.len(), 1);
    assert_eq!(events[0].data, "{\"a\":1}");
    assert_eq!(events[0].event, None);
}

/// A named event keeps its name, and a comment carries nothing.
#[test]
fn named_events_and_comments_are_distinguished() {
    let mut parser = SseParser::new();
    assert!(parser.push(b": keepalive\n\n").is_empty());
    let events = parser.push(b"event: content_block_delta\ndata: {\"x\":1}\n\n");
    assert_eq!(events.len(), 1);
    assert_eq!(events[0].event.as_deref(), Some("content_block_delta"));
    assert_eq!(events[0].data, "{\"x\":1}");
}

/// A multi-byte character split across two reads must survive: splitting on bytes and
/// decoding per frame is what makes that work.
#[test]
fn a_split_utf8_character_is_not_corrupted() {
    let frame = "data: {\"t\":\"你\"}\n\n".as_bytes().to_vec();
    let (first, second) = frame.split_at(frame.len() - 6);
    let mut parser = SseParser::new();
    assert!(parser.push(first).is_empty());
    let events = parser.push(second);
    assert_eq!(events.len(), 1);
    assert!(events[0].data.contains('你'), "{:?}", events[0].data);
}

/// A closing connection without a trailing blank line still yields the answer.
#[test]
fn a_final_frame_without_its_separator_is_flushed() {
    let mut parser = SseParser::new();
    assert!(parser.push(b"data: {\"a\":1}").is_empty());
    assert_eq!(parser.finish().len(), 1);
}

/// NDJSON: one document per line, and an incomplete tail is carried.
#[test]
fn ndjson_lines_are_returned_per_line() {
    let mut parser = LineParser::new();
    assert_eq!(parser.push(b"{\"a\":1}\n{\"b\"").len(), 1);
    assert_eq!(parser.push(b":2}\n").len(), 1);
    assert_eq!(parser.finish(), None);
}

/// A bare payload line is accepted too: the web API surface is undocumented and omits the
/// `data:` prefix in places.
#[test]
fn a_bare_payload_line_is_accepted_and_done_is_skipped() {
    assert_eq!(payload_json("data: {\"a\":1}").unwrap()["a"], 1);
    assert_eq!(payload_json("{\"a\":1}").unwrap()["a"], 1);
    assert!(payload_json("data: [DONE]").is_none());
    assert!(payload_json(": ping").is_none());
}

/// The "was it one document" fallback: a provider that ignores `stream: true` must not
/// deliver an empty answer.
#[test]
fn a_whole_document_is_recognised() {
    assert_eq!(single_document("{\"a\":1}").unwrap()["a"], 1);
    assert!(single_document("not json").is_none());
}

/// A sentinel endpoint (`api`/`web`) selects a variant, not a host.
#[test]
fn a_sentinel_endpoint_is_not_a_base_url() {
    assert!(is_sentinel("api"));
    assert!(is_sentinel("web"));
    assert!(!is_sentinel("https://api.deepseek.com/v1"));
}

/// All three envelopes, because each one breaks a naive reader:
///
/// - OpenAI's `{data:[{id}]}`;
/// - Codex's `{models:[{slug}]}` — reading `data[].id` yields an empty array with a 200,
///   which surfaced as "Synced 0 models";
/// - Copilot's **bare array** of rich rows;
/// - Gemini's `{models:[{name:"models/x"}]}`, where the routable id is `name` minus the
///   prefix (sending `models/gemini-2.5-pro` back as a model id is a 404).
#[test]
fn every_catalogue_envelope_is_read() {
    assert_eq!(
        catalogue_ids(&json!({ "data": [{ "id": "gpt-4o" }] })),
        vec!["gpt-4o".to_string()]
    );
    assert_eq!(
        catalogue_ids(&json!({ "models": [{ "slug": "gpt-5-codex" }] })),
        vec!["gpt-5-codex".to_string()]
    );
    assert_eq!(
        catalogue_ids(&json!([{ "id": "claude-sonnet-4" }])),
        vec!["claude-sonnet-4".to_string()]
    );
    assert_eq!(
        catalogue_ids(&json!({ "models": [{ "name": "models/gemini-2.5-pro" }] })),
        vec!["gemini-2.5-pro".to_string()]
    );
}

/// A row is dropped only when the provider says it cannot serve: visibility is UI placement
/// (Codex free accounts answer `visibility: "hide"` rows), and an absent entitlement signal
/// is not evidence either way.
#[test]
fn a_row_the_provider_calls_unusable_is_dropped() {
    let payload = json!([{
        "id": "opted-out", "policy": { "state": "disabled" }
    }, {
        "id": "hidden", "visibility": "hide"
    }, {
        "id": "not-callable", "supported_in_api": false
    }, {
        "id": "chat", "capabilities": { "type": "chat" }
    }, {
        "id": "not-chat", "capabilities": { "type": "completion" }
    }, {
        "id": "text-embedding-3", "capabilities": {}
    }, {
        "id": "gpt-4o"
    }]);
    let ids = catalogue_ids(&payload);
    assert_eq!(
        ids,
        vec!["hidden".to_string(), "chat".to_string(), "gpt-4o".to_string()]
    );
}

/// The disabled filter is about opting in, and a declarative discovery kind has no shape to
/// read at all.
#[test]
fn a_disabled_row_is_dropped_and_custom_discovery_reads_nothing() {
    assert!(is_disabled(&json!({"policy": {"state": "disabled"}})));
    assert!(!is_disabled(&json!({"policy": {"state": "enabled"}})));
    let payload = json!({"data": [{"id": "a", "policy": {"state": "disabled"}}, {"id": "b"}]});
    let listed = parse_catalogue(&DiscoveryKind::Bearer { path: None }, &payload);
    assert_eq!(listed.len(), 1);
    assert_eq!(listed[0].id, "b");
    assert!(parse_catalogue(&DiscoveryKind::Custom, &payload).is_empty());
}

fn assistant_with_call() -> Message {
    Message {
        role: MessageRole::Assistant,
        content: MessageContent::Text(String::new()),
        name: None,
        tool_call_id: None,
        tool_calls: Some(vec![ToolCall {
            id: "call_1".into(),
            name: "search".into(),
            arguments: "{\"q\":\"x\"}".into(),
        }]),
    }
}

/// An assistant turn that only called tools has `content: null`. `""` is a message the
/// model believes it already sent, and some providers reject it.
#[test]
fn an_assistant_tool_turn_has_null_content() {
    let request = ChatRequest {
        model: "m".into(),
        messages: vec![assistant_with_call()],
        ..ChatRequest::default()
    };
    let wire = compat::messages(&request, true);
    assert_eq!(wire[0]["content"], serde_json::Value::Null);
    assert_eq!(wire[0]["tool_calls"][0]["function"]["name"], "search");
}

/// Reasoning is never text, under any of its three names.
#[test]
fn reasoning_is_never_folded_into_the_answer() {
    for field in ["reasoning_content", "reasoning", "thinking"] {
        let chunk = json!({"choices": [{"delta": {field: "hm"}, "finish_reason": null}]});
        let events = compat::stream_events(&chunk);
        assert!(
            matches!(events.as_slice(), [StreamEvent::Reasoning { .. }]),
            "{field}: {events:?}"
        );
    }
    let events = compat::stream_events(&json!({"choices": [{"delta": {"content": "hello"}}]}));
    assert!(matches!(events.as_slice(), [StreamEvent::Text { .. }]));
}

/// The legacy `function_call` spelling still means "run a tool".
#[test]
fn the_legacy_finish_reason_maps_to_tool_calls() {
    assert_eq!(
        compat::finish_reason(Some("function_call")),
        FinishReason::ToolCalls
    );
    assert_eq!(
        compat::finish_reason(Some("tool_calls")),
        FinishReason::ToolCalls
    );
    assert_eq!(compat::finish_reason(None), FinishReason::Stop);
}

/// An object-shaped `arguments` is re-serialized rather than dropped: dropping it makes the
/// model call the tool with no arguments at all.
#[test]
fn object_arguments_are_serialized_not_dropped() {
    let raw = json!([{"id": "c1", "function": {"name": "t", "arguments": {"a": 1}}}]);
    let calls = compat::tool_calls(Some(&raw)).unwrap();
    assert_eq!(calls[0].arguments, "{\"a\":1}");
}

/// A tool fragment carries its `index`, which is what the accumulator keys on.
#[test]
fn tool_fragments_keep_their_index_and_partial_arguments() {
    let chunk = json!({"choices": [{"delta": {"tool_calls": [
        {"index": 0, "id": "c0", "function": {"name": "search", "arguments": "{\"q\":"}},
        {"index": 1, "function": {"arguments": "{}"}}
    ]}}]});
    let events = compat::stream_events(&chunk);
    assert_eq!(events.len(), 2);
    match &events[0] {
        StreamEvent::ToolCall {
            index,
            arguments_delta,
            ..
        } => {
            assert_eq!(*index, 0);
            assert_eq!(arguments_delta.as_deref(), Some("{\"q\":"));
        }
        other => panic!("{other:?}"),
    }
}
