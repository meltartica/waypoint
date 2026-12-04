//! `ToolRunner`: one gateway-owned tool call — MCP, web search, or python.
//!
//! The agent loop decides **which** calls are the gateway's
//! ([`wp_features::partition_tool_calls`]) and in what order results return; this file
//! decides what running one means. Three kinds, and the classification is the one
//! `AGENTS.md` §9 calls out: `partitionToolCalls` must treat `web_search` and `python`
//! as gateway calls, because checking only the `mcp__` prefix made `web_search` a
//! *client* call that nobody ran — the turn then ended with `finish_reason:
//! tool_calls`, zero results and an empty reply.
//!
//! ## A failure is a result, never a failed turn
//!
//! Every arm returns [`ToolOutput`], including a sandbox that is down, a search
//! backend that is unreachable and a server that rejected the call. The model reads
//! the failure and can say so; a failed turn cannot.
//!
//! ## MCP transport selection is data
//!
//! A row says `stdio` or `http`, and that decides which transport answers. `stdio`
//! executes a **local process with this API's privileges**, which is why only a
//! DB-registered command is ever run and why every spawn is killed on drop.

use std::sync::Arc;

use futures::future::BoxFuture;
use serde_json::Value;
use wp_features::mcp::http::{HttpTransport, ReqwestTransportClient};
use wp_features::mcp::names::parse_tool_name;
use wp_features::mcp::process::TokioSpawner;
use wp_features::mcp::stdio::StdioTransport;
use wp_features::mcp::transport::{call_tool_message, Transport, TransportReply};
use wp_features::mcp::{McpServerRecord, McpTransportKind};
use wp_features::sandbox::{python_result_to_tool_text, run_python, ReqwestSandboxHttp, SandboxClient};
use wp_features::search::{
    results_to_tool_text, web_search, SearchConfig, WEB_SEARCH_TOOL_NAME,
};
use wp_features::{ToolOutput, ToolRunner};
use wp_types::ToolCall;

use crate::wiring::search_http::SearchHttpClient;

/// Where a server row comes from.
///
/// A seam rather than a pool handle: the runner is given the record it needs, so a
/// test states one row instead of owning a database. The production implementation is
/// a single indexed read on `mcp_servers.slug`.
pub trait McpServers: Send + Sync {
    /// The record for a slug, when the row exists.
    fn by_slug<'a>(&'a self, slug: &'a str) -> BoxFuture<'a, Option<McpServerRecord>>;
}

/// No servers at all: the state a fresh install is in, and what a test uses when it
/// is not about MCP.
#[derive(Debug, Default, Clone, Copy)]
pub struct NoServers;

impl McpServers for NoServers {
    fn by_slug<'a>(&'a self, _slug: &'a str) -> BoxFuture<'a, Option<McpServerRecord>> {
        Box::pin(async { None })
    }
}

/// The python tool's name, as `partition_tool_calls` matches it.
///
/// Declared here rather than re-exported: the sandbox advertises the definition and
/// the loop classifies it by name, so the name is the contract between them and this
/// constant is the reader of it.
pub const PYTHON_TOOL_NAME: &str = "python";

/// The three tools, in one place.
pub struct GatewayToolRunner {
    sandbox: Arc<SandboxClient<ReqwestSandboxHttp>>,
    search: Arc<SearchHttpClient>,
    search_config: SearchConfig,
    servers: Arc<dyn McpServers>,
    http: reqwest::Client,
}

impl GatewayToolRunner {
    /// Build it from the seams the state holds.
    pub fn new(
        sandbox: Arc<SandboxClient<ReqwestSandboxHttp>>,
        search: Arc<SearchHttpClient>,
        search_config: SearchConfig,
        servers: Arc<dyn McpServers>,
        http: reqwest::Client,
    ) -> Self {
        Self { sandbox, search, search_config, servers, http }
    }

    /// A runner with no MCP servers, for a test or a fresh install.
    pub fn without_servers(
        sandbox: Arc<SandboxClient<ReqwestSandboxHttp>>,
        search: Arc<SearchHttpClient>,
    ) -> Self {
        Self::new(sandbox, search, SearchConfig::default(), Arc::new(NoServers), reqwest::Client::new())
    }

    /// One MCP call, over whichever transport the row declares.
    async fn call_mcp(&self, slug: &str, tool: &str, arguments: &str) -> ToolOutput {
        let Some(server) = self.servers.by_slug(slug).await else {
            // An unknown slug is a stale client config, not a failed turn.
            return ToolOutput::failed(format!("No MCP server is registered as \"{slug}\"."));
        };
        if !server.model_callable() {
            // `enabled` and `invocable` are separate decisions, and this is the one a
            // model must respect.
            return ToolOutput::failed(format!(
                "MCP server \"{}\" is not callable by a model.",
                server.name
            ));
        }
        let arguments: Value = serde_json::from_str(arguments).unwrap_or(Value::Null);
        let message = call_tool_message(tool, &arguments);
        let reply = match server.transport {
            McpTransportKind::Stdio => {
                StdioTransport::new(TokioSpawner).send(&server, &message, None).await
            }
            McpTransportKind::Http => {
                HttpTransport::new(ReqwestTransportClient::new(self.http.clone()))
                    .send(&server, &message, None)
                    .await
            }
        };
        match reply {
            Ok(reply) => reply_to_output(&server, reply),
            Err(err) => ToolOutput::failed(err.message),
        }
    }

    /// One web search. Never throws: a backend error is `{results: [], note}` and
    /// [`results_to_tool_text`] renders the note.
    async fn search_tool(&self, arguments: &str) -> ToolOutput {
        let query = query_of(arguments).unwrap_or_default();
        if query.trim().is_empty() {
            return ToolOutput::failed("web_search needs a \"query\" argument.");
        }
        let response = web_search(&*self.search, &self.search_config, &query, None).await;
        ToolOutput::ok(results_to_tool_text(&response))
    }

    /// One python run. A down or unconfigured sandbox answers the model with a
    /// **result**, never a failed turn.
    async fn python_tool(&self, arguments: &str) -> ToolOutput {
        let parsed: Value = serde_json::from_str(arguments).unwrap_or(Value::Null);
        let code = parsed.get("code").and_then(Value::as_str).unwrap_or_default();
        if code.trim().is_empty() {
            return ToolOutput::failed("python needs a \"code\" argument.");
        }
        let timeout = parsed.get("timeout_ms").and_then(Value::as_u64);
        let result = run_python(&self.sandbox, code, timeout).await;
        let text = python_result_to_tool_text(&result);
        if result.ok {
            ToolOutput::ok(text)
        } else {
            ToolOutput::failed(text)
        }
    }
}

impl ToolRunner for GatewayToolRunner {
    async fn run(&self, call: &ToolCall) -> ToolOutput {
        if let Some((slug, tool)) = parse_tool_name(&call.name) {
            return self.call_mcp(slug, tool, &call.arguments).await;
        }
        match call.name.as_str() {
            WEB_SEARCH_TOOL_NAME => self.search_tool(&call.arguments).await,
            PYTHON_TOOL_NAME => self.python_tool(&call.arguments).await,
            // The loop only hands over calls `partition_tool_calls` classified as the
            // gateway's, so an unknown name here is a bug in that split — and saying
            // so is better than an empty result the model has to guess about.
            other => ToolOutput::failed(format!(
                "\"{other}\" is not a gateway-owned tool."
            )),
        }
    }
}

/// Render one MCP reply for the model.
///
/// `content[].text` is the spec's shape and what every server in practice sends; the
/// whole `result` is the fallback so a server with a non-standard shape still reaches
/// the model with something it can read.
fn reply_to_output(server: &McpServerRecord, reply: TransportReply) -> ToolOutput {
    if let Some(error) = reply.error() {
        return ToolOutput::failed(format!("{} reported an error: {}", server.name, error.message));
    }
    let Some(result) = reply.result() else {
        // A notification's answer: accepted, nothing to report.
        return ToolOutput::ok(format!("{} accepted the call.", server.name));
    };
    let text = result
        .get("content")
        .and_then(Value::as_array)
        .map(|parts| {
            parts
                .iter()
                .filter_map(|part| part.get("text").and_then(Value::as_str))
                .collect::<Vec<_>>()
                .join("\n")
        })
        .filter(|text| !text.is_empty())
        .unwrap_or_else(|| result.to_string());
    ToolOutput::ok(text)
}

/// The `query` argument, allowing the two spellings servers use.
fn query_of(arguments: &str) -> Option<String> {
    let parsed: Value = serde_json::from_str(arguments).ok()?;
    parsed
        .get("query")
        .or_else(|| parsed.get("q"))
        .and_then(Value::as_str)
        .map(str::to_owned)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::wiring::testing::state;

    /// The dispatch that `partitionToolCalls` depends on: `mcp__` is namespaced, and
    /// `web_search`/`python` are gateway calls that are **not** prefixed. A runner that
    /// only understood the prefix would make the other two client calls nobody runs.
    #[tokio::test]
    async fn the_three_gateway_tool_kinds_are_dispatched() {
        let runner = GatewayToolRunner::without_servers(
            state().features.sandbox.clone(),
            state().features.search.clone(),
        );

        // An unknown MCP slug is a result, not a failed turn.
        let mcp = ToolCall {
            id: "1".into(),
            name: "mcp__unknown__read".into(),
            arguments: "{}".into(),
        };
        let output = runner.run(&mcp).await;
        assert!(!output.ok);
        assert!(output.content.contains("unknown"));

        // A search with no query is refused with a sentence the model can act on.
        let search = ToolCall {
            id: "2".into(),
            name: WEB_SEARCH_TOOL_NAME.into(),
            arguments: "{}".into(),
        };
        let output = runner.run(&search).await;
        assert!(!output.ok);
        assert!(output.content.contains("query"));

        // Python with no code likewise.
        let python = ToolCall {
            id: "3".into(),
            name: PYTHON_TOOL_NAME.into(),
            arguments: "{}".into(),
        };
        let output = runner.run(&python).await;
        assert!(!output.ok);
        assert!(output.content.contains("code"));
    }

    /// An unconfigured sandbox answers with a **tool result**: the model is told the
    /// feature is off rather than the turn failing.
    #[tokio::test]
    async fn an_unconfigured_sandbox_is_a_result_and_not_a_failed_turn() {
        let runner = GatewayToolRunner::without_servers(
            crate::wiring::sandbox_http::client(None),
            state().features.search.clone(),
        );
        let call = ToolCall {
            id: "1".into(),
            name: PYTHON_TOOL_NAME.into(),
            arguments: r#"{"code":"print(1)"}"#.into(),
        };
        let output = runner.run(&call).await;
        // Not ok, but a result: `ToolOutput` is what the loop feeds back.
        assert!(!output.content.is_empty());
        assert!(output.content.to_lowercase().contains("sandbox") || !output.ok);
    }

    /// The tool names this file matches on are the names the crate advertises, or the
    /// loop would offer a tool nothing can run.
    #[test]
    fn the_tool_names_match_the_advertised_definitions() {
        assert_eq!(WEB_SEARCH_TOOL_NAME, "web_search");
        assert_eq!(PYTHON_TOOL_NAME, "python");
        assert_eq!(wp_features::search::web_search_tool().name, WEB_SEARCH_TOOL_NAME);
    }

    /// `content[].text` is preferred and the raw `result` is the fallback, so a
    /// non-standard server still reaches the model with something readable.
    #[test]
    fn a_spelling_of_the_result_reaches_the_model() {
        let server = McpServerRecord {
            id: "s1".into(),
            name: "Files".into(),
            slug: "files".into(),
            transport: McpTransportKind::Http,
            command: None,
            args: Vec::new(),
            env: std::collections::BTreeMap::new(),
            url: Some("https://example.test/mcp".into()),
            enabled: true,
            invocable: true,
        };
        let reply_message: wp_features::JsonRpcMessage = serde_json::from_value(serde_json::json!({
            "jsonrpc": "2.0",
            "id": 3,
            "result": { "content": [ { "type": "text", "text": "hello" } ] },
        }))
        .expect("a JSON-RPC response parses");
        let output = reply_to_output(&server, TransportReply::body(reply_message));
        assert!(output.ok);
        assert_eq!(output.content, "hello");
    }
}
