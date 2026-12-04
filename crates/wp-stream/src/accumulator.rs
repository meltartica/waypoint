//! Tool-call argument reassembly, and the positional rule for their results.
//!
//! Providers split a tool call across chunks: the first fragment carries `index`,
//! usually `id` and `name`, and the rest carry only more `arguments` text. Gemini
//! is the exception and sends a whole `functionCall` at once. The fragments are
//! **partial JSON** — `{"q":` is a valid fragment and an invalid document — so the
//! only correct handling is to concatenate by `index` and parse **after the stream
//! ends**. Parsing per chunk fails on every streamed call, and silently substituting
//! `{}` for the arguments makes the model call the tool with no arguments at all.
//!
//! Results, once a gateway tool has run, follow a second rule: calls inside one
//! turn run in **parallel**, but results are matched **positionally** on the next
//! turn. Reordering them attaches the wrong output to the wrong call, which reads
//! as the model hallucinating; [`ordered_results`] restores the model's order from
//! whatever order the tasks happened to finish in.
//!
//! And a third: never re-emit a `tool_call` for a tool the gateway executed. The
//! adapter already streamed that call; re-emitting it makes the client run the tool
//! a second time and leaves a row spinning forever. [`gateway_results`] therefore
//! produces `tool_result` events and nothing else.

use serde_json::Value;
use wp_types::StreamEvent;

/// One tool call rebuilt from all of its fragments.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CompleteToolCall {
    /// Groups the fragments; also the position in the model's turn.
    pub index: u32,
    /// Present on the first fragment.
    pub id: Option<String>,
    /// Present on the first fragment.
    pub name: Option<String>,
    /// The concatenated partial JSON. Still unparsed, by design.
    pub arguments: String,
}

impl CompleteToolCall {
    /// Parse the reassembled arguments.
    ///
    /// Only meaningful once the stream has ended: before that the text is a
    /// fragment and this returns `Err`. Callers that need `{}` for an absent body
    /// should say so themselves rather than have it invented here.
    pub fn arguments_json(&self) -> Result<Value, serde_json::Error> {
        serde_json::from_str(&self.arguments)
    }
}

/// Reassembles `tool_call` fragments by `index`.
///
/// Calls are kept in **first-seen order**, which is the model's emission order;
/// they are not re-sorted by index, because a provider that interleaves fragments
/// is already telling us the order it meant.
#[derive(Debug, Default)]
pub struct ToolCallAccumulator {
    calls: Vec<CompleteToolCall>,
}

impl ToolCallAccumulator {
    /// An accumulator with no calls.
    pub fn new() -> Self {
        Self::default()
    }

    /// Fold one fragment in.
    ///
    /// `id` and `name` are only sent on the first fragment, so a later `None`
    /// never clears them.
    pub fn push(
        &mut self,
        index: u32,
        id: Option<&str>,
        name: Option<&str>,
        arguments_delta: Option<&str>,
    ) {
        let position = match self.calls.iter().position(|call| call.index == index) {
            Some(position) => position,
            None => {
                self.calls.push(CompleteToolCall {
                    index,
                    id: None,
                    name: None,
                    arguments: String::with_capacity(arguments_delta.map_or(0, str::len)),
                });
                self.calls.len() - 1
            }
        };
        let call = &mut self.calls[position];
        if call.id.is_none() {
            call.id = id.map(str::to_owned);
        }
        if call.name.is_none() {
            call.name = name.map(str::to_owned);
        }
        if let Some(fragment) = arguments_delta {
            call.arguments.push_str(fragment);
        }
    }

    /// Fold a whole event in, if it is a tool call.
    ///
    /// Returns whether the event was a tool call, so a caller can route the rest of
    /// the vocabulary elsewhere without matching twice.
    pub fn push_event(&mut self, event: &StreamEvent) -> bool {
        match event {
            StreamEvent::ToolCall {
                index,
                id,
                name,
                arguments_delta,
            } => {
                self.push(
                    *index,
                    id.as_deref(),
                    name.as_deref(),
                    arguments_delta.as_deref(),
                );
                true
            }
            _ => false,
        }
    }

    /// The calls assembled so far, in the model's original order.
    pub fn complete(&self) -> &[CompleteToolCall] {
        &self.calls
    }

    /// The calls assembled so far, consumed.
    pub fn into_complete(self) -> Vec<CompleteToolCall> {
        self.calls
    }

    /// How many distinct calls have been seen.
    pub fn len(&self) -> usize {
        self.calls.len()
    }

    /// Whether no call fragment has arrived.
    pub fn is_empty(&self) -> bool {
        self.calls.is_empty()
    }
}

/// The outcome of one gateway-executed call.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ToolOutcome {
    /// Position of the call in the model's original order — the only thing that
    /// makes positional matching work.
    pub position: usize,
    /// The call this answers.
    pub call_id: String,
    /// Tool name.
    pub name: String,
    /// Whether it succeeded.
    pub ok: bool,
    /// Rendered output, already truncated by the feature.
    pub content: String,
}

/// Put outcomes back in the model's original order.
///
/// Calls in a turn run in parallel, so the completion order is the network's, not
/// the model's. Sorting is stable, so two outcomes that somehow share a position
/// keep the order they arrived in rather than a made-up one.
pub fn ordered_results(mut outcomes: Vec<ToolOutcome>) -> Vec<ToolOutcome> {
    outcomes.sort_by_key(|outcome| outcome.position);
    outcomes
}

/// Turn gateway outcomes into the events the caller must see.
///
/// Exactly one `tool_result` per outcome, in the model's order, and **never** a
/// `tool_call`: the adapter already streamed the call, and a second one asks the
/// client to run a tool the gateway already ran.
pub fn gateway_results(outcomes: Vec<ToolOutcome>) -> Vec<StreamEvent> {
    ordered_results(outcomes)
        .into_iter()
        .map(|outcome| StreamEvent::ToolResult {
            id: outcome.call_id,
            name: outcome.name,
            ok: outcome.ok,
            content: outcome.content,
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn fragment(index: u32, delta: &str) -> StreamEvent {
        StreamEvent::ToolCall {
            index,
            id: None,
            name: None,
            arguments_delta: Some(delta.into()),
        }
    }

    fn first_fragment(index: u32, id: &str, name: &str, delta: &str) -> StreamEvent {
        StreamEvent::ToolCall {
            index,
            id: Some(id.into()),
            name: Some(name.into()),
            arguments_delta: Some(delta.into()),
        }
    }

    /// Invariant: fragments concatenate by `index`, and are only parsed after the
    /// stream ends.
    #[test]
    fn fragments_concatenate_by_index_and_parse_only_at_the_end() {
        let mut accumulator = ToolCallAccumulator::new();
        accumulator.push_event(&first_fragment(0, "call_a", "search", r#"{"q":"#));
        // Mid-stream the text is a fragment: still unparsable, and that is correct.
        assert!(accumulator.complete()[0].arguments_json().is_err());
        accumulator.push_event(&fragment(0, r#""rust"}"#));
        accumulator.push_event(&fragment(0, ""));

        let calls = accumulator.complete();
        assert_eq!(calls.len(), 1);
        assert_eq!(calls[0].index, 0);
        assert_eq!(calls[0].id.as_deref(), Some("call_a"));
        assert_eq!(calls[0].name.as_deref(), Some("search"));
        assert_eq!(calls[0].arguments, r#"{"q":"rust"}"#);
        assert_eq!(calls[0].arguments_json().unwrap()["q"], "rust");
    }

    /// Two calls, one of them a single fragment, both in the model's order — with
    /// a partial fragment that never becomes valid JSON on its own.
    #[test]
    fn two_calls_keep_the_models_order() {
        let mut accumulator = ToolCallAccumulator::new();
        accumulator.push_event(&first_fragment(0, "c0", "search", r#"{"q":"#));
        accumulator.push_event(&fragment(0, r#""a"}"#));
        accumulator.push_event(&fragment(0, ""));
        accumulator.push_event(&first_fragment(1, "c1", "python", r#"{"code":"1+1"}"#));

        let calls = accumulator.complete();
        assert_eq!(calls.len(), 2);
        assert_eq!(calls[0].arguments, r#"{"q":"a"}"#);
        assert_eq!(calls[1].arguments, r#"{"code":"1+1"}"#);
        assert_eq!(calls[1].arguments_json().unwrap()["code"], "1+1");
    }

    /// Invariant: results keep the model's original order even when they complete
    /// out of order, because they are matched positionally on the next turn.
    #[test]
    fn results_are_ordered_by_call_position_not_by_completion() {
        let outcomes = vec![
            ToolOutcome {
                position: 2,
                call_id: "c2".into(),
                name: "python".into(),
                ok: true,
                content: "third".into(),
            },
            ToolOutcome {
                position: 0,
                call_id: "c0".into(),
                name: "search".into(),
                ok: true,
                content: "first".into(),
            },
            ToolOutcome {
                position: 1,
                call_id: "c1".into(),
                name: "search".into(),
                ok: false,
                content: "second".into(),
            },
        ];
        let ordered = ordered_results(outcomes);
        let ids: Vec<&str> = ordered.iter().map(|o| o.call_id.as_str()).collect();
        assert_eq!(ids, vec!["c0", "c1", "c2"]);
        assert_eq!(ordered[0].content, "first");
    }

    /// Invariant: a gateway-executed tool is emitted as `tool_result` and nothing
    /// else. A re-emitted `tool_call` makes the client run it a second time.
    #[test]
    fn a_gateway_tool_produces_exactly_one_tool_result_event() {
        let events = gateway_results(vec![ToolOutcome {
            position: 0,
            call_id: "c0".into(),
            name: "mcp__files__read".into(),
            ok: true,
            content: "contents".into(),
        }]);
        assert_eq!(events.len(), 1);
        assert!(matches!(events[0], StreamEvent::ToolResult { .. }));
        assert!(!events
            .iter()
            .any(|e| matches!(e, StreamEvent::ToolCall { .. })));
    }
}
