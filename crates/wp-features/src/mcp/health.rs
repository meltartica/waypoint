//! Health = `initialize` + `tools/list`, and nothing more.
//!
//! The dashboard column this fills is read by an operator deciding whether to trust
//! a server, so the check has to answer one question honestly: does this process
//! spawn, respond, and speak MCP?
//!
//! ## Why `tools/call` is not part of it
//!
//! Invoking a tool would be stronger evidence, but the only safe arguments are
//! **empty** ones, and most tools reject an empty object on required-field
//! validation. The result is a red status on a server that is perfectly healthy —
//! and a false red is worse than a shallow green, because it trains the operator to
//! ignore the column that exists to warn them.
//!
//! ## Never throws
//!
//! A failure **is** the result: [`HealthResult::ok`] is false and `message` says
//! why. The TS version wrapped the whole body in `try/catch` for this reason, and
//! the dashboard's "check every server" call depends on it — one unreachable server
//! must not reject the batch.
//!
//! ## Never checked is not failing
//!
//! `status: NULL` in the row means nothing has ever tested this server, which is a
//! third state beside ok and error. [`is_stale`] is what the dashboard uses to
//! decide whether to re-probe; a rename or a toggle must **not** clear the stored
//! status, while a change to the command/args/env/url must, because the stored
//! green was earned by a configuration that no longer exists.

use crate::mcp::transport::{McpServerRecord, Transport};
#[cfg(test)]
use crate::mcp::jsonrpc::JsonRpcMessage;
use crate::mcp::{initialize_message, list_tools_message};

/// How long a stored status is treated as fresh before the dashboard re-probes it.
///
/// Without this window every page load re-probes every server, and a dashboard left
/// open on auto-refresh spawns processes continuously.
pub const STATUS_TTL_MS: u64 = 5 * 60 * 1000;

/// The outcome of one check.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct HealthResult {
    /// Whether the server answered both calls.
    pub ok: bool,
    /// `"N tools"` when ok, otherwise the failure reason in the server's own words.
    pub message: String,
    /// The tool count when ok, `None` when the check could not establish one.
    pub tool_count: Option<usize>,
}

impl HealthResult {
    /// A failure with a reason and no count.
    pub fn failed(message: impl Into<String>) -> Self {
        Self {
            ok: false,
            message: message.into(),
            tool_count: None,
        }
    }

    /// The success shape: a count and its rendering.
    pub fn tools(count: usize) -> Self {
        Self {
            ok: true,
            message: format!("{count} {}", if count == 1 { "tool" } else { "tools" }),
            tool_count: Some(count),
        }
    }
}

/// True when a stored `last_checked_at` is old enough to re-probe.
///
/// `None` means never checked, which is always stale. Takes `now` as a parameter so
/// the decision is testable without a clock.
pub fn is_stale(last_checked_ms: Option<u64>, now_ms: u64) -> bool {
    match last_checked_ms {
        None => true,
        Some(at) => now_ms.saturating_sub(at) > STATUS_TTL_MS,
    }
}

/// Check that a server is reachable and speaks MCP. Never fails: a failure **is** the
/// result.
pub async fn check_health<T: Transport>(
    transport: &T,
    server: &McpServerRecord,
) -> HealthResult {
    let init = match transport.send(server, &initialize_message(), None).await {
        Ok(reply) => reply,
        Err(err) => return HealthResult::failed(err.message),
    };
    // Reachable but broken: report the server's own message, not "unreachable".
    if let Some(error) = init.error() {
        return HealthResult::failed(error.message.clone());
    }

    let tools = match transport.send(server, &list_tools_message(), init.session_id.as_deref()).await
    {
        Ok(reply) => reply,
        Err(err) => return HealthResult::failed(err.message),
    };
    if let Some(error) = tools.error() {
        return HealthResult::failed(error.message.clone());
    }
    let Some(list) = tools.result().and_then(|result| result.get("tools")) else {
        // Answered, but not with a tools list: a shape problem, and saying so beats
        // reporting "0 tools" as if it were healthy and empty.
        return HealthResult::failed("server did not return a tools list");
    };
    match list.as_array() {
        Some(tools) => HealthResult::tools(tools.len()),
        None => HealthResult::failed("server did not return a tools list"),
    }
}

/// A transport that answers a scripted sequence, for the tests.
#[cfg(test)]
pub(crate) struct ScriptedTransport {
    answers: std::sync::Mutex<Vec<Result<crate::mcp::TransportReply, crate::mcp::TransportError>>>,
}

#[cfg(test)]
impl ScriptedTransport {
    pub(crate) fn new(
        answers: Vec<Result<crate::mcp::TransportReply, crate::mcp::TransportError>>,
    ) -> Self {
        Self {
            answers: std::sync::Mutex::new(answers),
        }
    }
}

#[cfg(test)]
impl Transport for ScriptedTransport {
    async fn send(
        &self,
        _server: &McpServerRecord,
        _message: &JsonRpcMessage,
        _session_id: Option<&str>,
    ) -> Result<crate::mcp::TransportReply, crate::mcp::TransportError> {
        let mut answers = self.answers.lock().unwrap();
        if answers.is_empty() {
            return Err(crate::mcp::TransportError::new("ran out of scripted answers"));
        }
        answers.remove(0)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::mcp::jsonrpc::JsonRpcError;
    use crate::mcp::transport::{TransportError, TransportReply};
    use serde_json::json;

    fn server() -> McpServerRecord {
        McpServerRecord {
            id: "m1".into(),
            name: "Files".into(),
            slug: "files".into(),
            transport: crate::mcp::McpTransportKind::Http,
            command: None,
            args: Vec::new(),
            env: Default::default(),
            url: Some("https://mcp.example.test/mcp".into()),
            enabled: true,
            invocable: true,
        }
    }

    fn ok(id: u32, result: serde_json::Value) -> Result<TransportReply, TransportError> {
        Ok(TransportReply::body(JsonRpcMessage::response(json!(id), result)))
    }

    /// **The invariant.** A server that speaks MCP is green with a tool count, and a
    /// server that answers `initialize` with a JSON-RPC error is red with *its* message
    /// rather than "unreachable".
    #[tokio::test]
    async fn a_healthy_server_reports_its_tool_count_and_a_broken_one_reports_its_message() {
        let transport = ScriptedTransport::new(vec![
            ok(1, json!({"protocolVersion": "2025-11-25"})),
            ok(2, json!({"tools": [{"name": "read_file"}, {"name": "write_file"}]})),
        ]);
        let health = check_health(&transport, &server()).await;
        assert!(health.ok);
        assert_eq!(health.tool_count, Some(2));
        assert_eq!(health.message, "2 tools");

        let broken = ScriptedTransport::new(vec![Ok(TransportReply::body(JsonRpcMessage {
            jsonrpc: "2.0".into(),
            id: Some(json!(1)),
            method: None,
            params: None,
            result: None,
            error: Some(JsonRpcError::local(-32603, "initialize unavailable")),
        }))]);
        let health = check_health(&broken, &server()).await;
        assert!(!health.ok);
        assert_eq!(health.message, "initialize unavailable");
        assert_eq!(health.tool_count, None);
    }

    /// A transport failure is a red result, not a panic and not a batch-wide failure.
    #[tokio::test]
    async fn an_unreachable_server_is_a_result_not_an_error() {
        let transport = ScriptedTransport::new(vec![Err(TransportError::new("connect refused"))]);
        let health = check_health(&transport, &server()).await;
        assert!(!health.ok);
        assert_eq!(health.message, "connect refused");
    }

    /// A tool count of one reads as `1 tool`, and an answer without a `tools` array is
    /// a shape problem rather than a healthy empty server.
    #[tokio::test]
    async fn a_single_tool_reads_as_singular_and_a_missing_list_is_a_failure() {
        let transport = ScriptedTransport::new(vec![
            ok(1, json!({})),
            ok(2, json!({"tools": [{"name": "read_file"}]})),
        ]);
        assert_eq!(check_health(&transport, &server()).await.message, "1 tool");

        let shapeless = ScriptedTransport::new(vec![ok(1, json!({})), ok(2, json!({"result": 7}))]);
        let health = check_health(&shapeless, &server()).await;
        assert!(!health.ok);
        assert_eq!(health.message, "server did not return a tools list");
    }

    /// Never checked is stale; a fresh result is not; the boundary is the TTL.
    #[test]
    fn never_checked_is_stale_and_the_window_is_five_minutes() {
        assert_eq!(STATUS_TTL_MS, 300_000);
        assert!(is_stale(None, 0));
        assert!(!is_stale(Some(1_000), 1_000 + STATUS_TTL_MS));
        assert!(is_stale(Some(1_000), 1_001 + STATUS_TTL_MS));
    }
}
