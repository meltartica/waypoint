//! Which tool calls belong to the gateway, and which belong to the caller.
//!
//! ## The bug this module exists because of
//!
//! `partitionToolCalls` originally checked only the `mcp__` prefix. `web_search` is a
//! gateway built-in with no prefix, so it was classified as a **client** call: the
//! gateway never ran it, and the caller could not either — it had asked for search,
//! not been offered a tool. The turn ended with `finish_reason: tool_calls`, zero
//! tool results and an **empty reply**, and the trace looked like a model that
//! declined to answer.
//!
//! The same shape applies to `python`. So gateway-owned means one of:
//!
//! - a namespaced MCP tool (`mcp__<slug>__<tool>`), which only this gateway can reach;
//! - `web_search`, its own built-in;
//! - `python`, its own built-in.
//!
//! `hasGatewayTools` had the mirror-image bug: it must return true for a request that
//! opted into search or python, or the loop short-circuits before the tools it just
//! advertised can be called.
//!
//! ## Why misclassifying the other way is worse
//!
//! A caller may supply its own tools (a coding agent's local MCP servers, say)
//! alongside opting into the gateway's. Running one of *those* here would fail — no
//! such tool exists in this registry — and, worse, **swallow the call**: the client
//! never executes the tool it was asked for, and the model receives an error string
//! instead of a result while still producing a confident answer. A silently-skipped
//! local tool is indistinguishable from a successful turn.

use wp_types::ToolCall;

/// The gateway's own built-in tools, by the names they are advertised under.
pub const GATEWAY_BUILTINS: [&str; 2] = ["web_search", "python"];

/// The calls in one assistant turn, split by who must execute them.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct PartitionedCalls {
    /// Tools the gateway executes: namespaced MCP servers plus its own built-ins.
    pub gateway: Vec<ToolCall>,
    /// Everything else — forwarded to the client, never executed here.
    pub client: Vec<ToolCall>,
}

/// True when this gateway must run `name`.
pub fn is_gateway_tool(name: &str) -> bool {
    crate::mcp::parse_mcp_tool_name(name).is_some() || GATEWAY_BUILTINS.contains(&name)
}

/// True when any gateway-owned tool surface was requested for this turn.
///
/// Includes `wants_search` and `wants_python`, not just MCP: a request with
/// `web_search: true` and no `mcp` at all still has a tool the gateway must run.
pub fn has_gateway_tools(mcp_tools: bool, wants_search: bool, wants_python: bool) -> bool {
    mcp_tools || wants_search || wants_python
}

/// Split one turn's calls. Order is preserved inside each half, because the client
/// half is forwarded verbatim.
pub fn partition_tool_calls(calls: &[ToolCall]) -> PartitionedCalls {
    let mut partitioned = PartitionedCalls::default();
    for call in calls {
        if is_gateway_tool(&call.name) {
            partitioned.gateway.push(call.clone());
        } else {
            partitioned.client.push(call.clone());
        }
    }
    partitioned
}

#[cfg(test)]
mod tests {
    use super::*;

    fn call(name: &str) -> ToolCall {
        ToolCall {
            id: format!("c-{name}"),
            name: name.into(),
            arguments: "{}".into(),
        }
    }

    /// **The invariant.** `web_search` and `python` are gateway calls. Classifying
    /// `web_search` as a client call ended the turn with `finish_reason: tool_calls`,
    /// no results and an empty reply — the model asked, nobody ran it.
    #[test]
    fn web_search_and_python_are_gateway_calls() {
        let calls = vec![
            call("web_search"),
            call("python"),
            call("mcp__files__read_file"),
            call("client_tool"),
        ];
        let partitioned = partition_tool_calls(&calls);
        let gateway: Vec<&str> = partitioned.gateway.iter().map(|c| c.name.as_str()).collect();
        assert_eq!(gateway, vec!["web_search", "python", "mcp__files__read_file"]);
        assert_eq!(partitioned.client.len(), 1);
        assert_eq!(partitioned.client[0].name, "client_tool");
        assert!(is_gateway_tool("web_search"));
        assert!(is_gateway_tool("python"));
        assert!(!is_gateway_tool("websearch"));
    }

    /// **The invariant, the `hasGatewayTools` half.** Search or python alone must be
    /// enough to keep the loop alive.
    #[test]
    fn has_gateway_tools_includes_search_and_python() {
        assert!(has_gateway_tools(false, true, false));
        assert!(has_gateway_tools(false, false, true));
        assert!(has_gateway_tools(true, false, false));
        assert!(!has_gateway_tools(false, false, false));
    }

    /// A caller-supplied tool is forwarded untouched, in its original order, and
    /// never turned into a gateway error string.
    #[test]
    fn a_client_tool_is_forwarded_untouched() {
        let calls = vec![call("zeta"), call("alpha")];
        let partitioned = partition_tool_calls(&calls);
        assert!(partitioned.gateway.is_empty());
        let names: Vec<&str> = partitioned.client.iter().map(|c| c.name.as_str()).collect();
        assert_eq!(names, vec!["zeta", "alpha"]);
    }
}
