//! The transport seam: one registered server, one JSON-RPC message, one answer.
//!
//! Ported from the shapes in `services/mcp.ts` that survive being made explicit. The TS passed
//! `args: unknown` / `env: unknown` straight from a Prisma row and coerced them at the point of
//! use; here a [`McpServerRecord`] is built once, from the row, with the coercion already done.
//! Two consequences worth naming:
//!
//! - **A record cannot carry a different command than the row.** There is no `with_command`, and
//!   the stdio transport's only constructor takes a record (see `mcp::stdio`). That is the
//!   type-level half of "only a DB-registered command is ever run".
//! - **`enabled` and `invocable` are two fields, not one.** Registration makes a server reachable
//!   at `/mcp/<slug>`; `invocable` is whether a *model* may call it and it defaults to false,
//!   because for a stdio server a model's decision spawns a local process.
//!
//! Everything outbound is behind [`Transport`], so the HTTP and stdio paths are tested by
//! supplying an answer instead of a socket. The envelope itself is in `mcp::jsonrpc`.

use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use crate::mcp::jsonrpc::{JsonRpcError, JsonRpcMessage};
use crate::mcp::PROTOCOL_VERSION;
use wp_db::models::McpServerRow;

/// How this gateway reaches a registered server.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum McpTransportKind {
    /// Spawn a local process and speak newline-delimited JSON on its stdio.
    Stdio,
    /// Proxy each message to an upstream streamable-HTTP endpoint.
    Http,
}

impl McpTransportKind {
    /// Parse the column value, or `None` for a spelling this build cannot serve.
    pub fn parse(raw: &str) -> Option<Self> {
        match raw {
            "stdio" => Some(Self::Stdio),
            "http" => Some(Self::Http),
            _ => None,
        }
    }

    /// The column spelling.
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Stdio => "stdio",
            Self::Http => "http",
        }
    }
}

/// One registered server, as the transports see it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct McpServerRecord {
    /// Row id.
    pub id: String,
    /// Display name, used in error text because an operator reads those.
    pub name: String,
    /// Globally unique; forms the public path and the tool namespace.
    pub slug: String,
    /// stdio or http.
    pub transport: McpTransportKind,
    /// stdio: the executable, from the row and nowhere else.
    pub command: Option<String>,
    /// stdio: arguments.
    pub args: Vec<String>,
    /// stdio: environment overrides layered over the process environment.
    pub env: BTreeMap<String, String>,
    /// http: the upstream URL.
    pub url: Option<String>,
    /// Whether external clients may reach the public endpoint.
    pub enabled: bool,
    /// Whether a **model** may call this server's tools. Defaults to false.
    pub invocable: bool,
}

impl McpServerRecord {
    /// Both switches, because either alone is the wrong question.
    ///
    /// An enabled but non-invocable server is reachable by external clients and off-limits to a
    /// model; a disabled invocable one must not be dialled at all.
    pub const fn model_callable(&self) -> bool {
        self.enabled && self.invocable
    }

    /// True when the public endpoint should answer for this slug.
    pub const fn publicly_reachable(&self) -> bool {
        self.enabled
    }
}

impl From<&McpServerRow> for McpServerRecord {
    /// Project a row. A transport string this build cannot serve becomes `http`, the read-only
    /// path: guessing `stdio` from an unknown value would run a process for a row whose meaning
    /// is not understood.
    fn from(row: &McpServerRow) -> Self {
        Self {
            id: row.id.clone(),
            name: row.name.clone(),
            slug: row.slug.clone(),
            transport: McpTransportKind::parse(&row.transport).unwrap_or(McpTransportKind::Http),
            command: row.command.clone(),
            args: row.args.value().cloned().unwrap_or_default(),
            env: row.env.value().cloned().unwrap_or_default(),
            url: row.url.clone(),
            enabled: row.enabled,
            invocable: row.invocable,
        }
    }
}

/// What one message produced.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct TransportReply {
    /// The JSON-RPC answer, or `None` for an accepted notification (202).
    pub body: Option<JsonRpcMessage>,
    /// Session id the upstream assigned or echoed.
    pub session_id: Option<String>,
    /// HTTP status for an http transport; `200` for a stdio one, which has none.
    pub status: u16,
}

impl TransportReply {
    /// A stdio answer, which is always a 200 with a body.
    pub fn body(body: JsonRpcMessage) -> Self {
        Self {
            body: Some(body),
            session_id: None,
            status: 200,
        }
    }

    /// A 202: accepted, and deliberately without a body.
    pub fn accepted(session_id: Option<String>) -> Self {
        Self {
            body: None,
            session_id,
            status: 202,
        }
    }

    /// True when the upstream accepted the message without answering it.
    pub const fn is_accepted(&self) -> bool {
        self.status == 202
    }

    /// The `result` of the answer, when there is one.
    pub fn result(&self) -> Option<&Value> {
        self.body.as_ref()?.result.as_ref()
    }

    /// The `error` of the answer, when the server reported one.
    pub fn error(&self) -> Option<&JsonRpcError> {
        self.body.as_ref()?.error.as_ref()
    }
}

/// A transport failure, reduced to a message.
///
/// The TS threw `Error` and every caller caught it for its `.message`; keeping the shape means
/// the loop's recorded failures read the same as they used to.
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
#[error("{message}")]
pub struct TransportError {
    /// What failed. Must not quote a credential from the row's `env`.
    pub message: String,
}

impl TransportError {
    /// Build one. `message` must already be safe to log.
    pub fn new(message: impl Into<String>) -> Self {
        Self {
            message: message.into(),
        }
    }

    /// A server row that cannot be dialled at all.
    pub fn unusable(server: &McpServerRecord, what: &str) -> Self {
        Self::new(format!(
            "MCP server \"{}\" has no {what} configured",
            server.name
        ))
    }
}

/// One JSON-RPC message to a registered server.
///
/// Narrow on purpose: a transport answers a message, it does not know what the message means.
/// `session_id` is passed back in because the streamable-HTTP spec makes it a per-conversation
/// header the client must echo.
#[allow(async_fn_in_trait)] // awaited in place by the callers; never boxed as a `dyn`
pub trait Transport {
    /// Deliver one message and return what came back.
    async fn send(
        &self,
        server: &McpServerRecord,
        message: &JsonRpcMessage,
        session_id: Option<&str>,
    ) -> Result<TransportReply, TransportError>;
}

/// The `initialize` handshake every server gets before anything else.
///
/// The version is this gateway's, not the server's: a server that answers with a different one is
/// still usable, and refusing on a version mismatch was never the behaviour here.
pub fn initialize_message() -> JsonRpcMessage {
    JsonRpcMessage::request(
        1,
        "initialize",
        json!({
            "protocolVersion": PROTOCOL_VERSION,
            "capabilities": {},
            "clientInfo": { "name": "waypoint", "version": "1.0.0" },
        }),
    )
}

/// `tools/list`, which is the second and last call a health check makes.
pub fn list_tools_message() -> JsonRpcMessage {
    JsonRpcMessage::request(2, "tools/list", json!({}))
}

/// `tools/call` for one tool.
///
/// `arguments` defaults to `{}` rather than being omitted: several servers reject a call with no
/// `arguments` field at all, and an empty object is the honest spelling of "the model passed
/// nothing".
pub fn call_tool_message(name: &str, arguments: &Value) -> JsonRpcMessage {
    let arguments = if arguments.is_null() {
        json!({})
    } else {
        arguments.clone()
    };
    JsonRpcMessage::request(3, "tools/call", json!({ "name": name, "arguments": arguments }))
}

#[cfg(test)]
mod tests {
    use super::*;
    use wp_db::JsonColumn;

    fn row(enabled: bool, invocable: bool) -> McpServerRow {
        McpServerRow {
            id: "m1".into(),
            user_id: "u1".into(),
            name: "Files".into(),
            slug: "my_files".into(),
            transport: "stdio".into(),
            command: Some("npx".into()),
            args: JsonColumn::value_of(vec!["-y".into(), "srv".into()]),
            env: JsonColumn::absent(),
            url: None,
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

    /// **The invariant.** `enabled` and `invocable` are separate decisions, so the combinations
    /// answer two independent questions.
    #[test]
    fn enabled_and_invocable_are_separate_decisions() {
        let reachable_only = McpServerRecord::from(&row(true, false));
        assert!(reachable_only.publicly_reachable(), "a registered server is public");
        assert!(!reachable_only.model_callable(), "but not callable by a model");

        let model_only = McpServerRecord::from(&row(false, true));
        assert!(!model_only.publicly_reachable());
        assert!(!model_only.model_callable(), "a disabled server is never dialled");

        assert!(McpServerRecord::from(&row(true, true)).model_callable());
        assert!(!McpServerRecord::from(&row(false, false)).publicly_reachable());
    }

    /// The row's JSON columns arrive as typed values, so no transport has to re-coerce `unknown`
    /// at the point of use.
    #[test]
    fn a_row_projects_onto_a_record_with_its_columns_coerced() {
        let record = McpServerRecord::from(&row(true, true));
        assert_eq!(record.args, vec!["-y".to_string(), "srv".to_string()]);
        assert!(record.env.is_empty());
        assert_eq!(record.transport, McpTransportKind::Stdio);
        assert_eq!(record.slug, "my_files");
    }

    /// `tools/call` always carries an `arguments` object: several servers reject a call that
    /// omits the field entirely.
    #[test]
    fn a_tool_call_always_carries_an_arguments_object() {
        let message = call_tool_message("read_file", &Value::Null);
        let params = message.params.unwrap();
        assert_eq!(params["name"], json!("read_file"));
        assert_eq!(params["arguments"], json!({}));
    }
}
