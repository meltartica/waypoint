//! The tool surface: what each server advertises, in the gateway's flat namespace.
//!
//! Split from `agent/loop.rs` at the 300-line budget: that file runs the turns, this one asks the
//! servers what they can do.
//!
//! A per-server failure is **collected and skipped**, never fatal: one unreachable server must not
//! deny the model every other server's tools. The errors come back beside the tools so the caller can
//! report partial degradation instead of pretending the list was complete.

use serde_json::Value;

use crate::agent::{McpToolDefinition, ServerError};
use crate::mcp::transport::{McpServerRecord, Transport};
use crate::mcp::{list_tools_message, tool_name};

/// List the tools of every given server.
///
/// Returns the tools **and** the per-server failures. There is no error arm: a
/// listing failure is data, which is what keeps one broken server from costing the
/// model every other server's tools.
pub async fn collect_invocable_tools<T: Transport>(
    transport: &T,
    servers: &[McpServerRecord],
) -> (Vec<McpToolDefinition>, Vec<ServerError>) {
    let mut tools = Vec::new();
    let mut errors = Vec::new();
    for server in servers {
        match transport.send(server, &list_tools_message(), None).await {
            Ok(reply) => {
                if let Some(error) = reply.error() {
                    errors.push(ServerError {
                        server: server.name.clone(),
                        message: error.message.clone(),
                    });
                    continue;
                }
                let listed = reply
                    .result()
                    .and_then(|result| result.get("tools"))
                    .and_then(Value::as_array);
                for raw in listed.into_iter().flatten() {
                    if let Some(tool) = advertised_tool(server, raw) {
                        tools.push(tool);
                    }
                }
            }
            Err(err) => errors.push(ServerError {
                server: server.name.clone(),
                message: err.message,
            }),
        }
    }
    (tools, errors)
}

/// One server's answer for one tool, in the gateway's normalized shape.
fn advertised_tool(server: &McpServerRecord, raw: &Value) -> Option<McpToolDefinition> {
    let name = raw
        .get("name")
        .and_then(Value::as_str)
        .filter(|name| !name.is_empty())?;
    Some(McpToolDefinition {
        name: tool_name(&server.slug, name),
        description: raw
            .get("description")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_owned(),
        input_schema: raw
            .get("inputSchema")
            .cloned()
            .unwrap_or_else(|| serde_json::json!({"type": "object", "properties": {}})),
        server_slug: server.slug.clone(),
        server_name: server.name.clone(),
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::mcp::health::ScriptedTransport;
    use crate::mcp::{JsonRpcMessage, McpTransportKind, TransportError, TransportReply};
    use serde_json::json;

    fn server(slug: &str, name: &str) -> McpServerRecord {
        McpServerRecord {
            id: slug.into(),
            name: name.into(),
            slug: slug.into(),
            transport: McpTransportKind::Http,
            command: None,
            args: Vec::new(),
            env: Default::default(),
            url: Some("https://a.test/mcp".into()),
            enabled: true,
            invocable: true,
        }
    }


    /// A listing failure is collected beside the tools, never substituted for them.
    #[tokio::test]
    async fn a_listing_failure_is_collected_and_the_other_servers_survive() {
        let transport = ScriptedTransport::new(vec![
            Ok(TransportReply::body(JsonRpcMessage::response(
                json!(2),
                json!({"tools": [{"name": "read_file", "description": "reads"}]}),
            ))),
            Err(TransportError::new("connect refused")),
        ]);
        let servers = [server("good", "Good"), server("bad", "Bad")];
        let (tools, errors) = collect_invocable_tools(&transport, &servers).await;
        assert_eq!(tools.len(), 1);
        assert_eq!(tools[0].name, "mcp__good__read_file");
        assert_eq!(errors.len(), 1);
        assert_eq!(errors[0].server, "Bad");
        assert_eq!(errors[0].message, "connect refused");
    }
}
