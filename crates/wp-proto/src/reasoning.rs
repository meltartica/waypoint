//! Where reasoning goes, per surface — all five mappings in one place.
//!
//! Every adapter normalizes chain-of-thought onto
//! [`wp_types::StreamEvent::Reasoning`], and every surface has its **own** field
//! for it. A route that drops the event still compiles and still passes every
//! non-reasoning test; the visible symptom is a thinking model that looks stalled
//! for the whole reasoning phase, or worse, a scratchpad rendered as the answer.
//!
//! | Surface | Carrier | Must never land in |
//! |---|---|---|
//! | OpenAI Chat | `choices[0].delta.reasoning_content` | `delta.content` |
//! | Anthropic | `content_block` of type `thinking` + `thinking_delta` | a `text` block |
//! | Responses | `response.reasoning_summary_text.delta` | `response.output_text.delta` |
//! | Gemini | `parts:[{text, thought:true}]` | a part without `thought` |
//! | Ollama | `message.thinking` | `message.content` |
//!
//! The renderers live with their own protocol module (Anthropic needs block
//! open/close state, Gemini a whole candidate). This module owns the **table**, so
//! a reader can see all five decisions at once, and the test at the bottom drives
//! all five real renderers through the same assertion.

use crate::Protocol;

/// The one slot a surface puts reasoning in.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ReasoningSlot {
    /// OpenAI: `delta.reasoning_content` (the DeepSeek spelling, which OpenRouter
    /// and most compatible clients already read).
    OpenAiDelta,
    /// Anthropic: a `thinking` content block, closed before text or a tool call.
    AnthropicThinkingBlock,
    /// Responses: a `reasoning_summary_text.delta` event with a stable item id.
    ResponsesSummaryDelta,
    /// Gemini: a part carrying `thought: true`.
    GeminiThoughtPart,
    /// Ollama: `message.thinking`.
    OllamaThinking,
}

impl ReasoningSlot {
    /// The wire location, as it appears in a frame. Used in logs and docs.
    pub fn wire_path(self) -> &'static str {
        match self {
            ReasoningSlot::OpenAiDelta => "choices[0].delta.reasoning_content",
            ReasoningSlot::AnthropicThinkingBlock => "content_block[type=thinking]",
            ReasoningSlot::ResponsesSummaryDelta => "response.reasoning_summary_text.delta",
            ReasoningSlot::GeminiThoughtPart => "candidates[0].content.parts[thought]",
            ReasoningSlot::OllamaThinking => "message.thinking",
        }
    }
}

/// What a surface does with reasoning, as data.
#[derive(Debug, Clone, Copy)]
pub struct Mapping {
    /// Where a reasoning delta goes.
    pub slot: ReasoningSlot,
    /// The key (or event name) that carries it.
    pub carrier: &'static str,
    /// The answer-text location it must never occupy.
    pub never: &'static str,
}

/// The reasoning mapping of `p`.
///
/// Exhaustive by construction: adding a surface to [`Protocol`] without deciding
/// where its reasoning goes is a compile error, not a silently dropped event.
pub fn mapping(p: Protocol) -> Mapping {
    match p {
        Protocol::OpenAi => Mapping {
            slot: ReasoningSlot::OpenAiDelta,
            carrier: "reasoning_content",
            never: "delta.content",
        },
        Protocol::Anthropic => Mapping {
            slot: ReasoningSlot::AnthropicThinkingBlock,
            carrier: "thinking_delta",
            never: "text_delta",
        },
        Protocol::Responses => Mapping {
            slot: ReasoningSlot::ResponsesSummaryDelta,
            carrier: "response.reasoning_summary_text.delta",
            never: "response.output_text.delta",
        },
        Protocol::Gemini => Mapping {
            slot: ReasoningSlot::GeminiThoughtPart,
            carrier: "thought",
            never: "text part without thought",
        },
        Protocol::Ollama => Mapping {
            slot: ReasoningSlot::OllamaThinking,
            carrier: "thinking",
            never: "message.content",
        },
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use bytes::Bytes;
    use serde_json::Value;
    use wp_types::StreamEvent;

    /// The JSON payload of one frame, whatever framing carried it.
    fn payload(bytes: &Bytes) -> Value {
        let text = String::from_utf8_lossy(bytes).to_string();
        let line = text
            .lines()
            .find_map(|l| l.strip_prefix("data: "))
            .unwrap_or(text.as_str());
        serde_json::from_str(line.trim()).expect("frame payload is JSON")
    }

    fn reasoning(delta: &str) -> StreamEvent {
        StreamEvent::Reasoning {
            delta: delta.to_owned(),
        }
    }

    #[test]
    fn every_surface_has_a_distinct_reasoning_destination() {
        let slots: Vec<ReasoningSlot> = Protocol::ALL.iter().map(|p| mapping(*p).slot).collect();
        assert_eq!(slots.len(), 5);
        for (i, a) in slots.iter().enumerate() {
            for b in &slots[i + 1..] {
                assert_ne!(a, b, "two surfaces share a reasoning slot");
            }
        }
    }

    /// The five-surface invariant. Each renderer is the real one the axum shim
    /// calls; the assertion is identical for all five: the delta is present under
    /// the carrier and absent from the answer text.
    #[test]
    fn reasoning_is_a_first_class_event_on_all_five_surfaces() {
        let ev = reasoning("because");
        let delta = "because";

        let openai = crate::openai::chunk::render(
            &ev,
            &crate::openai::chunk::ChunkMeta::new("chatcmpl-1", "m", 1_700_000_000),
        );
        let openai = payload(&openai[0]);
        assert_eq!(openai["choices"][0]["delta"]["reasoning_content"], delta);
        assert!(openai["choices"][0]["delta"].get("content").is_none());

        let mut anth = crate::anthropic::event::Renderer::new("msg_1", "m");
        let frames = anth.push(&ev);
        let types: Vec<String> = frames
            .iter()
            .map(|f| payload(f)["type"].as_str().unwrap_or_default().to_owned())
            .collect();
        assert_eq!(types, ["content_block_start", "content_block_delta"]);
        assert_eq!(payload(&frames[0])["content_block"]["type"], "thinking");
        let d = &payload(&frames[1])["delta"];
        assert_eq!(d["type"], "thinking_delta");
        assert_eq!(d["thinking"], delta);
        assert!(d.get("text").is_none());

        let mut resp = crate::responses::event::Renderer::new("resp_1", "m", 1_700_000_000);
        let frames = resp.push(&ev);
        let text = String::from_utf8_lossy(&frames[0]).to_string();
        assert!(text.starts_with("event: response.reasoning_summary_text.delta\n"));
        assert_eq!(payload(&frames[0])["delta"], delta);
        assert!(!text.contains("output_text.delta"));

        let mut gem = crate::gemini::event::Renderer::new("m");
        let frames = gem.push(&ev);
        let part = &payload(&frames[0])["candidates"][0]["content"]["parts"][0];
        assert_eq!(part["thought"], Value::Bool(true));
        assert_eq!(part["text"], delta);

        let meta = crate::ollama::ndjson::OllamaMeta::new("m", "2026-01-01T00:00:00Z");
        let frames = crate::ollama::ndjson::render(&ev, &meta);
        let msg = &payload(&frames[0])["message"];
        assert_eq!(msg["thinking"], delta);
        assert_eq!(msg["content"], "");
    }

    #[test]
    fn the_table_names_the_answer_location_it_must_not_occupy() {
        for p in Protocol::ALL {
            let m = mapping(p);
            assert!(!m.carrier.is_empty(), "{p:?} has no carrier");
            assert!(!m.never.is_empty(), "{p:?} has no forbidden location");
            assert!(!m.slot.wire_path().is_empty());
        }
    }
}
