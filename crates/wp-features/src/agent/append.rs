//! Running a turn's gateway calls in parallel, and appending the exchange to the
//! conversation.
//!
//! ## Parallel, but in the model's original order
//!
//! Calls within one assistant turn run **concurrently**: a model asking for three
//! reads should not wait three times the stdio timeout, and each call is already
//! bounded by its own transport's ceiling.
//!
//! Results are returned in the model's **original order** regardless of completion
//! order. That is not cosmetic. Tool results are matched to calls **positionally** on
//! the next turn — the wire format has the assistant message carry the calls and one
//! `tool` message per result — so a result list reordered by whichever future
//! finished first attaches the wrong output to the wrong call. The model then reads
//! file B's contents as the answer to "read file A" and answers confidently from it,
//! which is the worst failure shape available here: no error, no trace, a wrong
//! answer built from real data.
//!
//! ## One assistant message, then one message per result
//!
//! [`append_tool_exchange`] appends an assistant message carrying `tool_calls` with
//! **empty content**, then one `tool` message per result keyed by `tool_call_id`.
//! Every provider's wire format expects exactly that shape: the results must
//! reference the ids from the turn that requested them.

use std::time::Instant;

use wp_types::{Message, MessageContent, MessageRole, ToolCall};

use crate::agent::ToolRunner;
#[cfg(test)]
use crate::agent::ToolOutput;

/// One completed tool exchange, kept for the transcript and for debugging.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct McpToolExchange {
    /// The call this answers, as the model emitted it.
    pub call: ToolCall,
    /// Whether the tool succeeded.
    pub ok: bool,
    /// Result text, or the error message when `ok` is false.
    pub content: String,
    /// How long the call took, for the log.
    pub duration_ms: u64,
}

/// Execute every gateway call in one assistant turn, concurrently, and return the
/// results in the order the model asked for them.
pub async fn run_tool_calls<R: ToolRunner>(runner: &R, calls: &[ToolCall]) -> Vec<McpToolExchange> {
    let futures = calls.iter().map(|call| async move {
        let started = Instant::now();
        let output = runner.run(call).await;
        McpToolExchange {
            call: call.clone(),
            ok: output.ok,
            content: output.content,
            duration_ms: u64::try_from(started.elapsed().as_millis()).unwrap_or(u64::MAX),
        }
    });
    // `join_all` preserves input order in its output, whatever order the futures
    // completed in. That is the property this module is named for.
    futures::future::join_all(futures).await
}

/// Append the assistant's tool-call turn and the results to the conversation.
///
/// `calls` is the model's full call list (including any the client must run) while
/// `results` covers only the gateway ones: the assistant message has to stay a
/// faithful record of what the model asked for, or the client half loses its ids.
pub fn append_tool_exchange(
    messages: &[Message],
    calls: &[ToolCall],
    results: &[McpToolExchange],
) -> Vec<Message> {
    let mut next = messages.to_vec();
    next.push(Message {
        role: MessageRole::Assistant,
        // Empty on purpose: this turn's substance is the calls, and several providers
        // reject an assistant message that carries both text and calls.
        content: MessageContent::Text(String::new()),
        name: None,
        tool_call_id: None,
        tool_calls: Some(calls.to_vec()),
    });
    next.extend(results.iter().map(|result| Message {
        role: MessageRole::Tool,
        content: MessageContent::Text(result.content.clone()),
        // Some providers render the tool name beside the result; harmless where unused.
        name: Some(result.call.name.clone()),
        tool_call_id: Some(result.call.id.clone()),
        tool_calls: None,
    }));
    next
}

/// A runner whose calls finish in **reverse** call order, so any reordering is visible.
///
/// The gate is a shared flag vector rather than a sleep: call `i` completes only after call
/// `i + 1` has, which is deterministic and needs no wall clock. A sleep would be flaky under
/// load and would still pass if the futures happened to finish in order.
#[cfg(test)]
pub(crate) struct SlowestLastRunner {
    pub(crate) done: std::sync::Arc<std::sync::Mutex<Vec<bool>>>,
    pub(crate) completion: std::sync::Arc<std::sync::Mutex<Vec<String>>>,
}

#[cfg(test)]
impl ToolRunner for SlowestLastRunner {
    async fn run(&self, call: &ToolCall) -> ToolOutput {
        let total = self.done.lock().expect("gate").len();
        let index: usize = call.id.parse().unwrap_or(0);
        // Bounded, so a gate bug fails the test rather than hanging it.
        for _ in 0..10_000 {
            let ready = {
                let done = self.done.lock().expect("gate");
                index + 1 >= total || done[index + 1]
            };
            if ready {
                break;
            }
            tokio::task::yield_now().await;
        }
        self.done.lock().expect("gate")[index] = true;
        self.completion
            .lock()
            .expect("completion order")
            .push(call.name.clone());
        ToolOutput::ok(format!("result for {}", call.name))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::{Arc, Mutex};

    fn call(id: &str, name: &str) -> ToolCall {
        ToolCall {
            id: id.into(),
            name: name.into(),
            arguments: "{}".into(),
        }
    }

    /// **The invariant.** Three calls complete in reverse order and the results still
    /// come back in the model's order, because the next turn matches them positionally.
    #[tokio::test]
    async fn results_return_in_the_models_original_order() {
        let done = Arc::new(Mutex::new(vec![false; 3]));
        let completion = Arc::new(Mutex::new(Vec::new()));
        let runner = SlowestLastRunner {
            done: Arc::clone(&done),
            completion: Arc::clone(&completion),
        };
        let calls = vec![call("0", "aaaaaa"), call("1", "bbbb"), call("2", "cc")];
        let results = run_tool_calls(&runner, &calls).await;

        let order = completion.lock().unwrap().clone();
        assert_eq!(
            order,
            vec!["cc", "bbbb", "aaaaaa"],
            "the gate makes completion order the reverse of call order"
        );
        assert_eq!(
            results.iter().map(|r| r.call.id.as_str()).collect::<Vec<_>>(),
            vec!["0", "1", "2"],
            "results must follow the call order, not the completion order"
        );
        assert_eq!(results[0].content, "result for aaaaaa");
    }

    /// The assistant message carries the calls and empty content, then one `tool`
    /// message per result keyed by the call id.
    #[test]
    fn an_exchange_appends_one_assistant_message_then_one_result_per_call() {
        let history = vec![Message {
            role: MessageRole::User,
            content: MessageContent::Text("read it".into()),
            name: None,
            tool_call_id: None,
            tool_calls: None,
        }];
        let calls = vec![call("1", "mcp__files__read"), call("2", "client_tool")];
        let results = vec![McpToolExchange {
            call: calls[0].clone(),
            ok: true,
            content: "contents".into(),
            duration_ms: 3,
        }];
        let appended = append_tool_exchange(&history, &calls, &results);

        assert_eq!(appended.len(), 3);
        assert_eq!(appended[1].role, MessageRole::Assistant);
        assert_eq!(appended[1].content, MessageContent::Text(String::new()));
        assert_eq!(appended[1].tool_calls.as_deref(), Some(calls.as_slice()));
        assert_eq!(appended[2].role, MessageRole::Tool);
        assert_eq!(appended[2].tool_call_id.as_deref(), Some("1"));
        assert_eq!(appended[2].content, MessageContent::Text("contents".into()));
        // A call the client must run keeps its id in the assistant message.
        assert_eq!(appended[1].tool_calls.as_ref().unwrap()[1].id, "2");
    }
}
