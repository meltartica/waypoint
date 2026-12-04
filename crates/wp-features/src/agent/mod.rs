//! The agent loop: let a model call tools, feed the results back, and continue.
//!
//! Ported from `services/mcp-agent.ts`. Without this a model can only *return* a
//! tool call and the caller's client runs it; executing here means **a model's
//! decision spawns a local process with this API's privileges**, so the gates are
//! the design:
//!
//! 1. The caller's role must hold `mcp.invoke` — checked by the route, which is the
//!    only layer that knows who is calling.
//! 2. The **operator** must have marked that specific server `invocable`
//!    ([`McpServerRecord::model_callable`], `enabled` **and** `invocable`).
//! 3. The **request** must ask for it (`mcp: true`, or `mcp_servers: [...]`).
//!    Nobody gets tools injected ambiently.
//!
//! None of the three is redundant, and folding any two together makes a registered
//! server model-callable the moment it is added.
//!
//! ## Two seams, both narrow
//!
//! - [`ChatExecutor`](crate::ChatExecutor) runs one buffered turn. The loop is in
//!   this crate and the router is in `wp-adapters`, which sits above it, so a
//!   trait is the only direction that compiles (see the crate docs).
//! - [`ToolRunner`] executes one gateway-owned call. It is a seam rather than a
//!   direct dispatch because the three kinds of gateway tool — an MCP server, web
//!   search, the python sandbox — need three different transports, three different
//!   settings lookups and (for search) an instance configuration this crate must
//!   not read. `wp-api` owns that assembly; the loop owns the bounds and the
//!   ordering, which are the parts with invariants.

use wp_db::models::McpServerRow;
use wp_types::{TokenUsage, ToolCall, ToolDefinition};

pub mod append;
/// The loop itself. Named `loop` to match the TS module, spelled `r#loop` because
/// `loop` is a Rust keyword — the file is still `agent/loop.rs`.
pub mod r#loop;
pub mod surface;
pub mod partition;

pub use append::{append_tool_exchange, run_tool_calls, McpToolExchange};
pub use partition::{has_gateway_tools, is_gateway_tool, partition_tool_calls, PartitionedCalls};
pub use r#loop::{run_loop, LoopOutcome};
pub use surface::collect_invocable_tools;

/// Hard cap on assistant→tool→assistant rounds for one request.
///
/// A model that keeps calling tools would otherwise loop forever and spend real
/// money. Reaching the cap is reported (the loop's `capped` flag), never silently
/// truncated: an answer that stops mid-investigation should say so.
pub const MAX_MCP_ROUNDS: u8 = 5;

/// One tool as advertised to a model, in the gateway's normalized shape.
#[derive(Debug, Clone, PartialEq)]
pub struct McpToolDefinition {
    /// The namespaced name the model must call: `mcp__<slug>__<tool>`.
    pub name: String,
    /// What it does, as the server declared it.
    pub description: String,
    /// JSON Schema for the arguments, passed through unchanged.
    pub input_schema: serde_json::Value,
    /// Which server it came from, for display.
    pub server_slug: String,
    /// The server's display name, used as a fallback description.
    pub server_name: String,
}

/// One server whose tool listing failed.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ServerError {
    /// The server's display name.
    pub server: String,
    /// Why listing failed, in the transport's words.
    pub message: String,
}

/// The model-visible MCP surface for one request.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct McpContext {
    /// Servers the model may call, already filtered to `enabled && invocable`.
    pub servers: Vec<crate::mcp::McpServerRecord>,
    /// The tools those servers advertised.
    pub tools: Vec<McpToolDefinition>,
    /// Per-server listing failures, surfaced so partial degradation is visible
    /// rather than being mistaken for a server with no tools.
    pub errors: Vec<ServerError>,
}

/// The outcome of one gateway-owned tool call.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ToolOutput {
    /// Whether the tool succeeded. An empty search result is **not** a failure of
    /// the turn, but it is recorded as `false` so the log tells the truth.
    pub ok: bool,
    /// The text the model reads. Already truncated by the feature that produced it.
    pub content: String,
}

impl ToolOutput {
    /// A successful result.
    pub fn ok(content: impl Into<String>) -> Self {
        Self {
            ok: true,
            content: content.into(),
        }
    }

    /// A failed call, reported to the model as a result rather than as a failed turn.
    pub fn failed(content: impl Into<String>) -> Self {
        Self {
            ok: false,
            content: content.into(),
        }
    }
}

/// Executes one gateway-owned tool call.
///
/// The loop decides **which** calls are the gateway's (see [`partition_tool_calls`])
/// and in what order results are returned; this trait decides what running one
/// means. A `ToolOutput` is returned for every outcome — including a sandbox that
/// is down — because a tool failure must reach the model as a result it can read.
#[allow(async_fn_in_trait)] // awaited in place; never boxed as a `dyn`
pub trait ToolRunner {
    /// Run one call.
    async fn run(&self, call: &ToolCall) -> ToolOutput;
}

/// Load the model-visible MCP surface for a request.
///
/// Returns `None` when the request did not ask for MCP at all, so the caller can
/// short-circuit without touching the database. `requested` narrows the set when a
/// client named servers explicitly; **unknown or non-invocable slugs are dropped
/// rather than erroring**, because a stale slug in a client's config must not fail
/// the whole request.
///
/// The tool listing itself is a transport call, so it lives in
/// [`collect_invocable_tools`]; this function is the pure filter, which is what lets
/// the `enabled`/`invocable` invariant be tested without a network.
pub fn load_context(
    enabled: bool,
    requested: Option<&[String]>,
    rows: &[McpServerRow],
) -> Option<McpContext> {
    if !enabled {
        return None;
    }
    let servers: Vec<_> = rows
        .iter()
        .map(crate::mcp::McpServerRecord::from)
        // the security boundary: both switches, not either
        .filter(|server| server.model_callable())
        .filter(|server| match requested {
            Some(slugs) if !slugs.is_empty() => slugs.iter().any(|slug| slug == &server.slug),
            _ => true,
        })
        .collect();
    Some(McpContext {
        servers,
        tools: Vec::new(),
        errors: Vec::new(),
    })
}

/// Merge MCP tools with the tools the caller supplied.
///
/// **Caller-supplied tools win a name collision.** They came from the client that is
/// watching and will execute them; an MCP tool must never silently shadow one the
/// client expects to handle itself, or the client receives a call for a tool it
/// never offered.
pub fn merge_tools(
    caller_tools: Option<&[ToolDefinition]>,
    mcp_tools: &[McpToolDefinition],
) -> Vec<ToolDefinition> {
    let caller = caller_tools.unwrap_or_default();
    let mut merged: Vec<ToolDefinition> = caller.to_vec();
    merged.extend(
        mcp_tools
            .iter()
            .filter(|tool| !caller.iter().any(|existing| existing.name == tool.name))
            .map(|tool| ToolDefinition {
                name: tool.name.clone(),
                description: Some(if tool.description.is_empty() {
                    format!("{} tool", tool.server_name)
                } else {
                    tool.description.clone()
                }),
                // MCP declares a JSON Schema and the normalized definition carries one
                // through unchanged, so no translation is needed for OpenAI-style calls.
                parameters: Some(if tool.input_schema.is_null() {
                    serde_json::json!({ "type": "object", "properties": {} })
                } else {
                    tool.input_schema.clone()
                }),
            }),
    );
    merged
}

/// True when `name` is a tool the **client** must run: not namespaced MCP, and not
/// one of the gateway's own built-ins.
pub fn is_client_tool(name: &str) -> bool {
    !is_gateway_tool(name)
}

/// Add two rounds' usage.
///
/// Saturating rather than wrapping: a provider that reports a nonsense count must not
/// turn a bill into a small number. The cache columns stay `None` only when **neither**
/// round reported them, because `Some(0)` and "unknown" are different answers to
/// "what did the cache cost me".
pub fn add_usage(total: TokenUsage, round: TokenUsage) -> TokenUsage {
    let cache = |a: Option<u32>, b: Option<u32>| match (a, b) {
        (None, None) => None,
        (a, b) => Some(a.unwrap_or(0).saturating_add(b.unwrap_or(0))),
    };
    TokenUsage {
        input_tokens: total.input_tokens.saturating_add(round.input_tokens),
        output_tokens: total.output_tokens.saturating_add(round.output_tokens),
        total_tokens: total.total_tokens.saturating_add(round.total_tokens),
        cache_read_tokens: cache(total.cache_read_tokens, round.cache_read_tokens),
        cache_write_tokens: cache(total.cache_write_tokens, round.cache_write_tokens),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use wp_db::models::McpServerRow;
    use wp_db::JsonColumn;

    fn row(slug: &str, enabled: bool, invocable: bool) -> McpServerRow {
        McpServerRow {
            id: format!("id-{slug}"),
            user_id: "u1".into(),
            name: format!("Server {slug}"),
            slug: slug.into(),
            transport: "http".into(),
            command: None,
            args: JsonColumn::absent(),
            env: JsonColumn::absent(),
            url: Some("https://mcp.example.test/mcp".into()),
            enabled,
            invocable,
            status: None,
            status_message: None,
            tool_count: None,
            last_checked_at: None,
            created_at: chrono::DateTime::UNIX_EPOCH.naive_utc(),
            updated_at: chrono::DateTime::UNIX_EPOCH.naive_utc(),
        }
    }

    /// **The invariant.** `enabled` alone never makes a server model-callable, and
    /// neither does `invocable` alone.
    #[test]
    fn enabled_and_invocable_are_filtered_as_two_separate_decisions() {
        let rows = [
            row("both", true, true),
            row("public-only", true, false),
            row("model-only", false, true),
        ];
        let context = load_context(true, None, &rows).expect("mcp was requested");
        let slugs: Vec<&str> = context.servers.iter().map(|s| s.slug.as_str()).collect();
        assert_eq!(slugs, vec!["both"]);
    }

    /// A request that did not ask for MCP gets `None`, so no query and no dialling
    /// happens at all.
    #[test]
    fn a_request_without_mcp_does_not_load_a_context() {
        assert!(load_context(false, None, &[row("both", true, true)]).is_none());
        assert!(load_context(true, None, &[]).unwrap().servers.is_empty());
    }

    /// A named slug narrows the set, and a stale slug is dropped rather than erroring.
    #[test]
    fn a_requested_slug_narrows_the_set_and_an_unknown_one_is_dropped() {
        let rows = [row("one", true, true), row("two", true, true)];
        let requested = vec!["two".to_string(), "gone".to_string()];
        let context = load_context(true, Some(&requested), &rows).expect("requested");
        assert_eq!(context.servers.len(), 1);
        assert_eq!(context.servers[0].slug, "two");
        // A non-invocable server is not reachable by naming it either.
        let rows = [row("one", true, false)];
        let context = load_context(true, Some(&["one".to_string()]), &rows).expect("requested");
        assert!(context.servers.is_empty());
    }

    /// The caller's own tool wins the name collision: the client, not the gateway,
    /// executes it.
    #[test]
    fn a_caller_tool_wins_a_name_collision() {
        let caller = vec![ToolDefinition {
            name: "mcp__files__read".into(),
            description: Some("the client's own".into()),
            parameters: None,
        }];
        let mcp = vec![McpToolDefinition {
            name: "mcp__files__read".into(),
            description: "the server's".into(),
            input_schema: serde_json::json!({"type": "object"}),
            server_slug: "files".into(),
            server_name: "Files".into(),
        }];
        let merged = merge_tools(Some(&caller), &mcp);
        assert_eq!(merged.len(), 1);
        assert_eq!(merged[0].description.as_deref(), Some("the client's own"));
    }
}
