//! The loop itself: ask, run the gateway's tools, append, ask again — bounded.
//!
//! ## The bound is the point
//!
//! A model that keeps calling tools would otherwise loop forever and spend real
//! money. [`MAX_MCP_ROUNDS`] is the hard cap, and reaching it is **reported**
//! (`LoopOutcome::capped`) rather than silently truncated: a reply that stopped
//! mid-investigation should say so.
//!
//! ## The loop continues only while gateway calls remain
//!
//! A turn that returns only **client** calls ends here. Those tools belong to the
//! caller's process, so the loop has nothing to run, and continuing would re-ask the
//! model with no new information — the same request, the same calls, five times, and
//! five bills.
//!
//! ## Collecting the tool surface
//!
//! [`collect_invocable_tools`] lists tools from every server that reached this point,
//! and a per-server failure is **collected and skipped**, never fatal: one
//! unreachable server must not deny the model every other server's tools. The errors
//! come back beside the tools so the caller can surface partial degradation instead
//! of pretending the list was complete.

use wp_types::{ChatRequest, ChatResponse, TokenUsage};

use crate::agent::{
    add_usage, append_tool_exchange, merge_tools, partition_tool_calls, run_tool_calls, McpContext,
    McpToolExchange, ToolRunner,
};
use crate::{ChatExecutor, ExecError};

/// What one request's loop produced.
#[derive(Debug, Clone, PartialEq)]
pub struct LoopOutcome {
    /// The last model answer.
    pub response: ChatResponse,
    /// How many turns were requested of the model.
    pub rounds: u8,
    /// Every gateway tool call that ran, in turn order.
    pub exchanges: Vec<McpToolExchange>,
    /// True when [`crate::agent::MAX_MCP_ROUNDS`] stopped the loop with work left.
    pub capped: bool,
    /// **Every** round's usage, summed.
    ///
    /// The last response's `usage` describes one round. A five-round turn is five
    /// billed generations, so the caller that writes the usage row must take this
    /// total instead — recording only the last round would under-report a tool-using
    /// turn by however many rounds ran before it.
    pub usage: TokenUsage,
}

/// Run the loop for one request.
///
/// The request's `tools` is replaced by the merged surface (client tools first, so a
/// caller's tool keeps its name on a collision). The conversation grows by one
/// assistant turn and one result per gateway call, and nothing else about the request
/// changes — sampling, model and limits belong to the caller.
pub async fn run_loop<E: ChatExecutor, R: ToolRunner>(
    executor: &E,
    runner: &R,
    context: &McpContext,
    request: ChatRequest,
) -> Result<LoopOutcome, ExecError> {
    let mut request = request;
    if !context.tools.is_empty() {
        request.tools = Some(merge_tools(request.tools.as_deref(), &context.tools));
    }

    let mut exchanges: Vec<McpToolExchange> = Vec::new();
    let mut last: Option<ChatResponse> = None;
    let mut usage = TokenUsage::default();

    for round in 1..=crate::agent::MAX_MCP_ROUNDS {
        let response = executor.run_turn(request.clone()).await?;
        usage = add_usage(usage, response.usage);
        let calls = response.tool_calls.clone().unwrap_or_default();
        let partitioned = partition_tool_calls(&calls);
        if partitioned.gateway.is_empty() {
            // Nothing for the gateway to run: the client owns the rest, or there were
            // no calls at all.
            return Ok(LoopOutcome {
                response,
                rounds: round,
                exchanges,
                capped: false,
                usage,
            });
        }
        let results = run_tool_calls(runner, &partitioned.gateway).await;
        request.messages = append_tool_exchange(&request.messages, &calls, &results);
        exchanges.extend(results);
        last = Some(response);
    }

    match last {
        Some(response) => Ok(LoopOutcome {
            response,
            rounds: crate::agent::MAX_MCP_ROUNDS,
            exchanges,
            capped: true,
            usage,
        }),
        // Only reachable if the cap were 0, which the constant forbids.
        None => Err(ExecError::new("the agent loop ran no rounds")),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::agent::McpToolDefinition;

    use crate::agent::{ToolOutput, MAX_MCP_ROUNDS};
    use serde_json::json;
    use std::sync::atomic::{AtomicU8, Ordering};
    use std::sync::Mutex;
    use wp_types::{FinishReason, ToolCall, ToolDefinition, TokenUsage};

    /// An executor that answers from a script and records what it was asked.
    struct ScriptedExecutor {
        answers: Mutex<Vec<ChatResponse>>,
        seen: Mutex<Vec<ChatRequest>>,
        turn: AtomicU8,
    }

    impl ScriptedExecutor {
        fn new(answers: Vec<ChatResponse>) -> Self {
            Self {
                answers: Mutex::new(answers),
                seen: Mutex::new(Vec::new()),
                turn: AtomicU8::new(0),
            }
        }
    }

    impl ChatExecutor for ScriptedExecutor {
        async fn run_turn(&self, request: ChatRequest) -> Result<ChatResponse, ExecError> {
            self.seen.lock().unwrap().push(request);
            let mut answers = self.answers.lock().unwrap();
            if answers.is_empty() {
                return Err(ExecError::new("script exhausted"));
            }
            self.turn.fetch_add(1, Ordering::SeqCst);
            Ok(answers.remove(0))
        }
    }

    struct EchoRunner;

    impl ToolRunner for EchoRunner {
        async fn run(&self, call: &ToolCall) -> ToolOutput {
            ToolOutput::ok(format!("ran {}", call.name))
        }
    }

    fn call(id: &str, name: &str) -> ToolCall {
        ToolCall {
            id: id.into(),
            name: name.into(),
            arguments: "{}".into(),
        }
    }

    fn answer(content: &str, calls: Vec<ToolCall>) -> ChatResponse {
        ChatResponse {
            id: "r1".into(),
            provider: wp_types::ProviderName::Openai,
            model: "gpt-4o".into(),
            content: content.into(),
            finish_reason: if calls.is_empty() {
                FinishReason::Stop
            } else {
                FinishReason::ToolCalls
            },
            usage: TokenUsage::new(1, 1),
            latency_ms: 1,
            tool_calls: (!calls.is_empty()).then_some(calls),
        }
    }

    fn request() -> ChatRequest {
        ChatRequest {
            model: "gpt-4o".into(),
            messages: vec![wp_types::Message {
                role: wp_types::MessageRole::User,
                content: wp_types::MessageContent::Text("hi".into()),
                name: None,
                tool_call_id: None,
                tool_calls: None,
            }],
            ..ChatRequest::default()
        }
    }

    /// **The invariant.** A turn with only client calls ends the loop: the gateway
    /// has nothing to run, and re-asking would bill the same request again.
    #[tokio::test]
    async fn a_turn_with_only_client_calls_ends_the_loop() {
        let executor = ScriptedExecutor::new(vec![answer("", vec![call("1", "client_tool")])]);
        let outcome = run_loop(&executor, &EchoRunner, &McpContext::default(), request())
            .await
            .expect("one turn");
        assert_eq!(outcome.rounds, 1);
        assert!(outcome.exchanges.is_empty());
        assert!(!outcome.capped);
        assert_eq!(executor.seen.lock().unwrap().len(), 1);
    }

    /// **The invariant.** Five rounds with gateway calls left is the cap, reported as
    /// capped rather than silently answered.
    #[tokio::test]
    async fn the_loop_stops_at_five_rounds_and_says_so() {
        let answers = (0..MAX_MCP_ROUNDS)
            .map(|_| answer("", vec![call("1", "mcp__files__read")]))
            .collect();
        let executor = ScriptedExecutor::new(answers);
        let outcome = run_loop(&executor, &EchoRunner, &McpContext::default(), request())
            .await
            .expect("five turns");
        assert_eq!(outcome.rounds, MAX_MCP_ROUNDS);
        assert!(outcome.capped, "the cap must be visible to the caller");
        assert_eq!(outcome.exchanges.len(), usize::from(MAX_MCP_ROUNDS));
        assert_eq!(executor.seen.lock().unwrap().len(), usize::from(MAX_MCP_ROUNDS));
    }

    /// A tool result is appended and the model is asked again, and the merged tool
    /// surface carries the MCP tool under its namespaced name.
    #[tokio::test]
    async fn a_gateway_call_is_run_appended_and_asked_again() {
        let executor = ScriptedExecutor::new(vec![
            answer("", vec![call("1", "mcp__files__read")]),
            answer("done", vec![]),
        ]);
        let context = McpContext {
            servers: Vec::new(),
            tools: vec![McpToolDefinition {
                name: "mcp__files__read".into(),
                description: "reads".into(),
                input_schema: json!({"type": "object"}),
                server_slug: "files".into(),
                server_name: "Files".into(),
            }],
            errors: Vec::new(),
        };
        let outcome = run_loop(&executor, &EchoRunner, &context, request())
            .await
            .expect("two turns");
        assert_eq!(outcome.rounds, 2);
        assert_eq!(outcome.response.content, "done");
        assert_eq!(outcome.exchanges.len(), 1);
        assert_eq!(outcome.exchanges[0].content, "ran mcp__files__read");

        let seen = executor.seen.lock().unwrap();
        let first: Vec<ToolDefinition> = seen[0].tools.clone().unwrap_or_default();
        assert_eq!(first[0].name, "mcp__files__read");
        assert_eq!(
            seen[1].messages.last().unwrap().role,
            wp_types::MessageRole::Tool
        );
    }

    /// **Billing.** Two rounds are two billed generations, so the total is the sum and
    /// not the last round. Reporting only the final turn would make every tool-using
    /// request look cheaper than it was, by exactly the rounds that did the digging.
    #[tokio::test]
    async fn the_usage_total_is_every_round_summed() {
        let executor = ScriptedExecutor::new(vec![
            answer("", vec![call("1", "mcp__files__read")]),
            answer("done", vec![]),
        ]);
        let outcome = run_loop(&executor, &EchoRunner, &McpContext::default(), request())
            .await
            .expect("two turns");
        // `answer` reports `TokenUsage::new(1, 1)` per round.
        assert_eq!(outcome.usage.input_tokens, 2);
        assert_eq!(outcome.usage.output_tokens, 2);
        assert_eq!(outcome.response.usage.input_tokens, 1, "the last round is unchanged");
    }
}
