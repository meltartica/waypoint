//! Wire invariants 2 to 6, asserted from **outside** the crate.
//!
//! These run against the public API only, which is the point: the eventual axum
//! handler is a shim over exactly this surface, so a test that needs `pub(crate)`
//! access proves nothing about what the handler can do. Invariant 1 (the
//! per-protocol error envelope) lives in `tests/errors.rs`.
//!
//! Every test is named after the scar it encodes:
//!
//! 2. reasoning dropped by a surface, so a thinking model looks stalled and its
//!    scratchpad is sometimes rendered as the answer;
//! 3. a gateway-executed tool re-emitted as a client call, so the tool runs twice
//!    and the row spins forever;
//! 4. `Connection` set on the streaming response, so nginx reports "upstream
//!    prematurely closed connection" while the API logs 200;
//! 5. SSE framing on the Ollama surface, where clients read zero records;
//! 6. a terminator sent twice, closing the client's stream twice — silently.

use bytes::Bytes;
use serde_json::{json, Value};
use wp_proto::error;
use wp_proto::{anthropic, gemini, ollama, openai, reasoning, responses, wire, Protocol};
use wp_types::{ChatResponse, FinishReason, ProviderName, StreamEvent, TokenUsage};

fn text_of(bytes: &Bytes) -> String {
    String::from_utf8_lossy(bytes).to_string()
}

fn joined(frames: &[Bytes]) -> String {
    frames.iter().map(text_of).collect()
}

/// One representative stream per surface, rendered by that surface's own renderer.
fn surface_frames(p: Protocol, events: &[StreamEvent]) -> Vec<Bytes> {
    match p {
        Protocol::OpenAi => {
            let meta = openai::ChunkMeta::new("c1", "m", 1);
            openai::stream(events, &meta)
        }
        Protocol::Anthropic => anthropic::Renderer::new("msg_1", "m").stream(events),
        Protocol::Responses => responses::Renderer::new("resp_1", "m", 1).stream(events),
        Protocol::Gemini => gemini::Renderer::new("m").stream(events),
        Protocol::Ollama => {
            let meta = ollama::OllamaMeta::new("m", "2026-01-01T00:00:00Z");
            ollama::stream(events, &meta)
        }
    }
}

#[test]
fn invariant_2_reasoning_reaches_every_surface_and_never_the_answer_text() {
    let ev = StreamEvent::Reasoning {
        delta: "SCRATCHPAD".into(),
    };
    let meta = openai::ChunkMeta::new("c1", "m", 1);
    let ollama_meta = ollama::OllamaMeta::new("m", "2026-01-01T00:00:00Z");

    let surfaces: Vec<(Protocol, Vec<Bytes>)> = vec![
        (Protocol::OpenAi, openai::render_chunk(&ev, &meta)),
        (
            Protocol::Anthropic,
            anthropic::Renderer::new("msg_1", "m").push(&ev),
        ),
        (
            Protocol::Responses,
            responses::Renderer::new("resp_1", "m", 1).push(&ev),
        ),
        (Protocol::Gemini, gemini::Renderer::new("m").push(&ev)),
        (Protocol::Ollama, ollama::render(&ev, &ollama_meta)),
    ];

    assert_eq!(surfaces.len(), 5);
    for (p, frames) in surfaces {
        assert!(!frames.is_empty(), "{p:?} dropped the reasoning event");
        let text = joined(&frames);
        assert!(text.contains("SCRATCHPAD"), "{p:?}: {text}");
        // The surface's own carrier must hold it...
        assert!(
            text.contains(reasoning::mapping(p).carrier),
            "{p:?} lost its carrier: {text}"
        );
        // ...and the answer-text slot must not. Gemini is the one surface whose
        // carrier IS a text part, so what it must never send is a text part
        // WITHOUT the thought flag.
        let forbidden: &[&str] = match p {
            Protocol::OpenAi => &["\"content\":\"SCRATCHPAD\""],
            Protocol::Anthropic => &["\"type\":\"text_delta\",\"text\":\"SCRATCHPAD\""],
            Protocol::Responses => &[
                "\"output_text\":\"SCRATCHPAD\"",
                "event: response.output_text.delta",
            ],
            Protocol::Gemini => &["\"parts\":[{\"text\":\"SCRATCHPAD\"}]"],
            Protocol::Ollama => &["\"content\":\"SCRATCHPAD\""],
        };
        for needle in forbidden {
            assert!(
                !text.contains(needle),
                "{p:?} folded reasoning into the answer ({needle}): {text}"
            );
        }
    }
}

#[test]
fn invariant_2_thinking_and_answer_text_never_share_a_frame_with_the_same_slot() {
    // Both a reasoning and a text delta: every surface must keep them apart.
    let events = [
        StreamEvent::Reasoning { delta: "R".into() },
        StreamEvent::Text { delta: "T".into() },
    ];
    for p in Protocol::ALL {
        let text = joined(&surface_frames(p, &events));
        assert!(text.contains('R'), "{p:?} lost the reasoning delta");
        assert!(text.contains('T'), "{p:?} lost the text delta");
        // A frame that carries both in one answer slot is the bug: the answer text
        // would read "RT".
        assert!(!text.contains("\"content\":\"RT\""), "{p:?}: {text}");
        assert!(!text.contains("\"output_text\":\"RT\""), "{p:?}: {text}");
    }
}

#[test]
fn invariant_3_a_gateway_tool_result_never_reads_as_a_client_call() {
    let ev = StreamEvent::ToolResult {
        id: "call_1".into(),
        name: "web_search".into(),
        ok: true,
        content: "42".into(),
    };
    let meta = openai::ChunkMeta::new("c1", "m", 1);
    let ollama_meta = ollama::OllamaMeta::new("m", "2026-01-01T00:00:00Z");

    let openai_text = joined(&openai::render_chunk(&ev, &meta));
    assert!(!openai_text.contains("tool_calls"), "{openai_text}");
    assert!(openai_text.contains("waypoint_tool_result"));

    let anth_text = joined(&anthropic::Renderer::new("msg_1", "m").push(&ev));
    assert!(!anth_text.contains("tool_use"), "{anth_text}");

    let resp_text = joined(&responses::Renderer::new("resp_1", "m", 1).push(&ev));
    assert!(!resp_text.contains("function_call"), "{resp_text}");

    let gem_text = joined(&gemini::Renderer::new("m").push(&ev));
    assert!(!gem_text.contains("functionCall"), "{gem_text}");
    assert!(gem_text.contains("\"waypoint\":true"), "{gem_text}");

    let ollama_text = joined(&ollama::render(&ev, &ollama_meta));
    assert!(!ollama_text.contains("tool_calls"), "{ollama_text}");
    let line: Value = serde_json::from_str(ollama_text.trim_end()).unwrap();
    assert_eq!(line["message"]["role"], "tool");
}

#[test]
fn invariant_4_streaming_headers_use_the_proxy_pair_and_never_connection() {
    for p in Protocol::ALL {
        let headers = wire::streaming_headers(p);
        let look = |name: &str| {
            headers
                .iter()
                .find(|(k, _)| k.eq_ignore_ascii_case(name))
                .map(|(_, v)| *v)
        };
        assert_eq!(look("Cache-Control"), Some("no-cache"), "{p:?}");
        assert_eq!(look("X-Accel-Buffering"), Some("no"), "{p:?}");
        assert_eq!(look("Connection"), None, "{p:?} set a hop-by-hop header");
        assert_eq!(look("Content-Type"), Some(p.content_type()), "{p:?}");
        assert_eq!(
            p.content_type(),
            if p == Protocol::Ollama {
                "application/x-ndjson"
            } else {
                "text/event-stream"
            }
        );
    }
}

#[test]
fn invariant_5_the_ollama_framer_never_emits_sse_framing() {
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
            model: "m".into(),
            id: "x".into(),
            usage: Some(TokenUsage::new(1, 2)),
        },
    ];
    let all = format!(
        "{}{}",
        joined(&surface_frames(Protocol::Ollama, &events)),
        text_of(&error::stream_error(Protocol::Ollama, "boom"))
    );
    assert!(!all.contains("data:"), "{all}");
    assert!(!all.contains("event:"), "{all}");
    for line in all.lines() {
        serde_json::from_str::<Value>(line).expect("every line is one JSON object");
    }
}

/// The protocol's own terminator, and how many times it appears in a whole stream.
fn terminator_count(p: Protocol, events: &[StreamEvent]) -> usize {
    let haystack = joined(&surface_frames(p, events));
    match p {
        Protocol::OpenAi => haystack.matches("data: [DONE]").count(),
        Protocol::Anthropic => haystack.matches("event: message_stop").count(),
        Protocol::Responses => haystack.matches("event: response.completed").count(),
        Protocol::Gemini => haystack.matches("\"finishReason\"").count(),
        Protocol::Ollama => haystack.matches("\"done\":true").count(),
    }
}

#[test]
fn invariant_6_every_surface_ends_with_its_own_terminator_exactly_once() {
    let done = StreamEvent::Done {
        finish_reason: FinishReason::Stop,
        model: "m".into(),
        id: "x".into(),
        usage: Some(TokenUsage::new(3, 4)),
    };
    // A duplicated terminal event is what the guard is for: adapters emit their own
    // `done`, so two is a real possibility and the second must be swallowed.
    let events = [
        StreamEvent::Text { delta: "hi".into() },
        done.clone(),
        done,
    ];
    for p in Protocol::ALL {
        assert_eq!(terminator_count(p, &events), 1, "{p:?} terminator count");
    }
}

#[test]
fn invariant_6_a_stream_with_no_terminal_event_is_never_given_a_fabricated_one() {
    for p in [
        Protocol::Anthropic,
        Protocol::Responses,
        Protocol::Gemini,
        Protocol::Ollama,
    ] {
        assert_eq!(
            terminator_count(p, &[]),
            0,
            "{p:?} reported a completion that never happened"
        );
    }
    // The OpenAI sentinel is written after the loop unconditionally, so even an
    // empty event list closes the client's parser cleanly.
    assert_eq!(terminator_count(Protocol::OpenAi, &[]), 1);
}

#[test]
fn one_normalized_response_renders_on_every_surface() {
    let response = ChatResponse {
        id: "abc".into(),
        provider: ProviderName::Openai,
        model: "gpt-x".into(),
        content: "hello".into(),
        finish_reason: FinishReason::Stop,
        usage: TokenUsage::new(2, 3),
        latency_ms: 11,
        tool_calls: None,
    };
    assert_eq!(
        openai::render_response(&response, 1)["choices"][0]["message"]["content"],
        "hello"
    );
    assert_eq!(
        anthropic::render_message(&response)["content"][0]["text"],
        "hello"
    );
    assert_eq!(
        responses::render_response(&response, 1, &json!({}))["output_text"],
        "hello"
    );
    assert_eq!(
        gemini::render_response(&response)["candidates"][0]["content"]["parts"][0]["text"],
        "hello"
    );
    let meta = ollama::OllamaMeta::new("gpt-x", "2026-01-01T00:00:00Z");
    assert_eq!(ollama::render_chat(&response, &meta)["message"]["content"], "hello");
    assert_eq!(ollama::render_generate(&response, &meta)["response"], "hello");
}
