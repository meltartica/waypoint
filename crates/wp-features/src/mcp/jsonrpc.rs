//! The JSON-RPC 2.0 envelope, and the two rules it exists to keep.
//!
//! Split from `mcp/transport.rs` at the 300-line budget: this is the **wire shape**, and that
//! file is the sending of it.
//!
//! `id` is `Option<Value>` rather than `Option<u32>` for two reasons, and both are behavioural
//! rather than stylistic:
//!
//! - the wire allows a **string** id, and several servers use one;
//! - **absent and `JSON null` are different facts.** The transports spec answers a notification
//!   (no id) and a response carrying `id: null` the same way — nothing to say, so `202` with no
//!   body — while a *request* with an id gets a body. A struct that collapsed both into `None`
//!   could not tell a malformed request from a notification, and would either answer a
//!   notification (a protocol violation some clients reject) or drop a real request.

use serde::{Deserialize, Serialize};
use serde_json::Value;

/// One JSON-RPC 2.0 message in either direction.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct JsonRpcMessage {
    /// Always `"2.0"`. Defaulted so a lenient parse accepts a body that omitted it.
    #[serde(default = "default_version")]
    pub jsonrpc: String,
    /// Request id: absent for a notification, `Value::Null` when sent as null.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub id: Option<Value>,
    /// The method, on a request or notification.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub method: Option<String>,
    /// Method arguments.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub params: Option<Value>,
    /// The answer, on a response.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub result: Option<Value>,
    /// The failure, on a response.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<JsonRpcError>,
}

/// The only protocol version this build writes.
fn default_version() -> String {
    "2.0".to_owned()
}

impl JsonRpcMessage {
    /// A request expecting an answer.
    pub fn request(id: u32, method: &str, params: Value) -> Self {
        Self {
            jsonrpc: default_version(),
            id: Some(Value::from(id)),
            method: Some(method.to_owned()),
            params: Some(params),
            result: None,
            error: None,
        }
    }

    /// A notification: no id, therefore no reply.
    pub fn notification(method: &str, params: Value) -> Self {
        Self {
            jsonrpc: default_version(),
            id: None,
            method: Some(method.to_owned()),
            params: Some(params),
            result: None,
            error: None,
        }
    }

    /// A successful response to `id`.
    pub fn response(id: Value, result: Value) -> Self {
        Self {
            jsonrpc: default_version(),
            id: Some(id),
            method: None,
            params: None,
            result: Some(result),
            error: None,
        }
    }

    /// Whether this message expects an answer.
    ///
    /// Both "no id" and "id: null" answer `false`, which is the rule that decides the 202. A
    /// message with an id is a request and gets a body.
    pub fn wants_response(&self) -> bool {
        matches!(&self.id, Some(value) if !value.is_null())
    }

    /// The method name, when this is a request or notification.
    pub fn method_name(&self) -> Option<&str> {
        self.method.as_deref()
    }
}

/// A JSON-RPC error object.
///
/// `message` is the server's own sentence and reaches both the operator and the model, so a
/// failure from a broken server reads as that server's complaint rather than as a gateway bug.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct JsonRpcError {
    /// JSON-RPC code, e.g. `-32601`.
    pub code: i64,
    /// The server's own message, shown to the operator and the model.
    pub message: String,
    /// Extra detail, when the server sent any.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub data: Option<Value>,
}

impl JsonRpcError {
    /// A gateway-side error, for a failure the upstream never got to report.
    pub fn local(code: i64, message: impl Into<String>) -> Self {
        Self {
            code,
            message: message.into(),
            data: None,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    /// **The invariant this shape exists for.** A request wants an answer; a notification and a
    /// response-with-null-id do not, and the difference decides 200 versus 202.
    #[test]
    fn only_a_message_with_a_non_null_id_wants_a_response() {
        assert!(JsonRpcMessage::request(1, "initialize", json!({})).wants_response());
        assert!(!JsonRpcMessage::notification("notifications/initialized", json!({})).wants_response());
        assert!(!JsonRpcMessage {
            jsonrpc: "2.0".into(),
            id: Some(Value::Null),
            method: None,
            params: None,
            result: Some(json!({})),
            error: None,
        }
        .wants_response());
    }

    /// A body without `jsonrpc` still parses (lenient input), and a message round-trips with the
    /// camelCase-free field names the spec uses.
    #[test]
    fn a_lenient_parse_defaults_the_version_and_the_message_round_trips() {
        let parsed: JsonRpcMessage =
            serde_json::from_str(r#"{"id":1,"method":"tools/list"}"#).expect("a request");
        assert_eq!(parsed.jsonrpc, "2.0");
        assert_eq!(parsed.method_name(), Some("tools/list"));
        let serialised = serde_json::to_string(&parsed).expect("serialisable");
        assert!(serialised.contains("\"jsonrpc\":\"2.0\""));
        assert!(!serialised.contains("result"), "absent fields are omitted");
    }
}
