//! The public endpoint: one request in, one framed answer out.
//!
//! Split from `mcp/mod.rs` at the 300-line budget, and along the seam the module already had:
//! `mod` decides **which** handler a path reaches (route order, method, the `Accept` rule), and
//! this file is the handler. Keeping them together meant a file where a routing bug and a
//! framing bug were forty lines apart and looked alike.
//!
//! The handler is generic over [`Transport`] and a slug lookup closure, so every status the
//! spec names (200, 202, 405, 404, 406, 502) is asserted with no socket and no database.

use serde_json::{json, Value};

use crate::mcp::jsonrpc::{JsonRpcError, JsonRpcMessage};
use crate::mcp::transport::{McpServerRecord, Transport};
use crate::mcp::{accept_allows, DashboardRoute, Method, PublicHandler, Resolution, RouteTable};

/// An incoming public request.
#[derive(Debug, Clone)]
pub struct PublicRequest<'a> {
    /// The HTTP method.
    pub method: Method,
    /// The full path, e.g. `/mcp/check-all`.
    pub path: &'a str,
    /// The `Accept` header, verbatim.
    pub accept: &'a str,
    /// The parsed JSON body, when there is one.
    pub body: Option<Value>,
}

impl<'a> PublicRequest<'a> {
    /// A `POST` with an `Accept` header and a body.
    pub fn post(path: &'a str, accept: &'a str, body: Option<Value>) -> Self {
        Self {
            method: Method::Post,
            path,
            accept,
            body,
        }
    }

    /// A `GET`, which carries no body.
    pub fn get(path: &'a str) -> Self {
        Self {
            method: Method::Get,
            path,
            accept: "",
            body: None,
        }
    }
}

/// A response this crate can produce on its own.
#[derive(Debug, Clone, PartialEq)]
pub struct GatewayResponse {
    /// HTTP status.
    pub status: u16,
    /// Body, or `None` for the 202 that must carry none.
    pub body: Option<Value>,
}

/// What handling one request produced.
#[derive(Debug, Clone, PartialEq)]
pub enum Dispatch {
    /// The public gateway answered.
    Answered(GatewayResponse),
    /// A dashboard handler must run; this crate does not implement auth or storage.
    Dashboard(DashboardRoute),
}

/// The public gateway, wired to a transport and a slug lookup.
pub struct Gateway<'a, T: Transport, F: Fn(&str) -> Option<McpServerRecord>> {
    /// The registration order in force.
    pub routes: &'a RouteTable,
    /// Where a message goes.
    pub transport: &'a T,
    /// Slug → registered row. A disabled row is still returned: it answers the same
    /// 404 from the endpoint, but "exists and is off" is a different fact to an
    /// operator than "does not exist".
    pub lookup: F,
}

impl<T: Transport, F: Fn(&str) -> Option<McpServerRecord>> Gateway<'_, T, F> {
    /// Dispatch one request.
    pub async fn handle(&self, request: PublicRequest<'_>) -> Dispatch {
        match self.routes.resolve(request.method, request.path) {
            Resolution::Dashboard(route) => Dispatch::Dashboard(route),
            Resolution::Public(handler, Some(slug)) => {
                let answer = match handler {
                    PublicHandler::Post => self.post(&slug, request.accept, request.body).await,
                    PublicHandler::Get => self.get(&slug),
                };
                Dispatch::Answered(answer)
            }
            Resolution::Public(_, None) | Resolution::NoMatch => Dispatch::Answered(not_found("")),
        }
    }

    /// `POST /:slug`: the JSON-RPC endpoint. Checks run in the order the spec makes
    /// observable: `Accept` first, then the slug, then the body.
    async fn post(&self, slug: &str, accept: &str, body: Option<Value>) -> GatewayResponse {
        if !accept_allows(accept) {
            return json_rpc_error(406, JsonRpcError::local(-32600, ACCEPT_MESSAGE));
        }
        let Some(server) = self.reachable(slug) else {
            return not_found(slug);
        };
        let parsed = body.and_then(|body| serde_json::from_value::<JsonRpcMessage>(body).ok());
        let Some(message) = parsed else {
            return json_rpc_error(400, JsonRpcError::local(-32700, "Parse error"));
        };
        let reply = match self.transport.send(&server, &message, None).await {
            Ok(reply) => reply,
            Err(err) => return json_rpc_error(502, JsonRpcError::local(-32603, err.message)),
        };
        if !message.wants_response() {
            return GatewayResponse { status: 202, body: None };
        }
        match reply.body {
            Some(body) => GatewayResponse {
                status: 200,
                body: Some(serde_json::to_value(body).unwrap_or(Value::Null)),
            },
            None => json_rpc_error(502, JsonRpcError::local(-32603, NO_RESPONSE_MESSAGE)),
        }
    }

    /// `GET /:slug`: this gateway holds no server-initiated stream.
    fn get(&self, slug: &str) -> GatewayResponse {
        if self.reachable(slug).is_none() {
            return not_found(slug);
        }
        json_rpc_error(405, JsonRpcError::local(-32601, NO_STREAM_MESSAGE))
    }

    /// The row, when it exists and is enabled.
    fn reachable(&self, slug: &str) -> Option<McpServerRecord> {
        (self.lookup)(slug).filter(McpServerRecord::publicly_reachable)
    }
}

/// The 406 sentence, kept as a constant so the test and the handler cannot drift.
const ACCEPT_MESSAGE: &str = "Accept header must include application/json and text/event-stream";
/// The 405 sentence.
const NO_STREAM_MESSAGE: &str = "This endpoint does not offer a server-initiated stream";
/// The 502 sentence for an upstream that answered with nothing.
const NO_RESPONSE_MESSAGE: &str = "Upstream returned no response";

/// The 404 an unknown or disabled slug gets, before any body is read.
fn not_found(slug: &str) -> GatewayResponse {
    let message = if slug.is_empty() {
        "unknown route".to_owned()
    } else {
        format!("No enabled MCP server for slug \"{slug}\"")
    };
    json_rpc_error(404, JsonRpcError::local(-32601, message))
}

/// A JSON-RPC error envelope at a given status.
fn json_rpc_error(status: u16, error: JsonRpcError) -> GatewayResponse {
    GatewayResponse {
        status,
        body: Some(json!({ "jsonrpc": "2.0", "id": Value::Null, "error": error })),
    }
}

/// A transport that answers from a fixed reply, for the contract tests.
#[cfg(test)]
use crate::mcp::transport::{TransportError, TransportReply};

/// A transport that answers from a fixed reply, for the contract tests.
#[cfg(test)]
pub(crate) struct CannedTransport {
    pub(crate) reply: Result<TransportReply, TransportError>,
}

#[cfg(test)]
impl Transport for CannedTransport {
    async fn send(
        &self,
        _server: &McpServerRecord,
        _message: &JsonRpcMessage,
        _session_id: Option<&str>,
    ) -> Result<TransportReply, TransportError> {
        self.reply.clone()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::mcp::McpTransportKind;
    use serde_json::json;

    const BOTH: &str = "application/json, text/event-stream";

    fn record(enabled: bool) -> McpServerRecord {
        McpServerRecord {
            id: "m1".into(),
            name: "Files".into(),
            slug: "files".into(),
            transport: McpTransportKind::Http,
            command: None,
            args: Vec::new(),
            env: Default::default(),
            url: Some("https://mcp.example.test/mcp".into()),
            enabled,
            invocable: true,
        }
    }

    fn canned(answer: Result<TransportReply, TransportError>) -> CannedTransport {
        CannedTransport { reply: answer }
    }

    fn lookup_ok(slug: &str) -> Option<McpServerRecord> {
        (slug == "files").then(|| record(true))
    }

    fn lookup_disabled(slug: &str) -> Option<McpServerRecord> {
        (slug == "files").then(|| record(false))
    }

    fn status_of(answer: Dispatch) -> u16 {
        match answer {
            Dispatch::Answered(response) => response.status,
            Dispatch::Dashboard(route) => panic!("expected a public answer, got {route:?}"),
        }
    }

    /// **The invariant, part two.** A request gets 200 with the upstream's JSON; a
    /// notification gets 202 and no body at all.
    #[tokio::test]
    async fn a_request_answers_200_json_and_a_notification_answers_202_with_no_body() {
        let routes = RouteTable::documented();
        let transport = canned(Ok(TransportReply::body(JsonRpcMessage::response(
            json!(1),
            json!({"ok": true}),
        ))));
        let gateway = Gateway { routes: &routes, transport: &transport, lookup: lookup_ok };

        let request = json!({"jsonrpc":"2.0","id":1,"method":"initialize","params":{}});
        let Dispatch::Answered(answer) = gateway
            .handle(PublicRequest::post("/mcp/files", BOTH, Some(request)))
            .await
        else {
            panic!("the public path must answer")
        };
        assert_eq!(answer.status, 200);
        assert_eq!(answer.body.unwrap()["result"]["ok"], json!(true));

        let notification = json!({"jsonrpc":"2.0","method":"notifications/initialized"});
        let Dispatch::Answered(answer) = gateway
            .handle(PublicRequest::post("/mcp/files", BOTH, Some(notification)))
            .await
        else {
            panic!("the public path must answer")
        };
        assert_eq!(answer.status, 202);
        assert!(answer.body.is_none(), "a 202 must carry no body");
    }

    /// **The invariant, part three.** `GET /mcp/<slug>` is 405 — this gateway holds no
    /// server-initiated stream — and an unknown or **disabled** slug is 404 on both methods.
    #[tokio::test]
    async fn get_is_405_and_an_unknown_or_disabled_slug_is_404() {
        let routes = RouteTable::documented();
        let transport = canned(Ok(TransportReply::body(JsonRpcMessage::response(
            json!(1),
            json!({}),
        ))));
        let gateway = Gateway { routes: &routes, transport: &transport, lookup: lookup_ok };

        assert_eq!(status_of(gateway.handle(PublicRequest::get("/mcp/files")).await), 405);
        assert_eq!(status_of(gateway.handle(PublicRequest::get("/mcp/nope")).await), 404);

        let disabled = Gateway { routes: &routes, transport: &transport, lookup: lookup_disabled };
        let body = Some(json!({"jsonrpc":"2.0","id":1,"method":"initialize"}));
        assert_eq!(
            status_of(disabled.handle(PublicRequest::post("/mcp/files", BOTH, body)).await),
            404,
            "a disabled server is not reachable even though the row exists"
        );
    }

    /// **The invariant, part four: route order beats specificity.** Declared after
    /// `/:slug`, `/check-all` is a slug named `check-all` and answered 406 by the public
    /// handler; declared first, it reaches its own dashboard handler.
    #[tokio::test]
    async fn route_order_beats_specificity() {
        let transport = canned(Ok(TransportReply::body(JsonRpcMessage::response(
            json!(1),
            json!({}),
        ))));

        let broken = RouteTable::check_all_after_wildcard();
        let gateway = Gateway { routes: &broken, transport: &transport, lookup: lookup_ok };
        // `Accept: application/json` only, as a plain dashboard fetch sends it: the
        // wildcard handler rejects the request before anything else can happen.
        let answer = gateway
            .handle(PublicRequest::post("/mcp/check-all", "application/json", None))
            .await;
        assert_eq!(status_of(answer), 406);

        let working = RouteTable::documented();
        let gateway = Gateway { routes: &working, transport: &transport, lookup: lookup_ok };
        assert_eq!(
            gateway
                .handle(PublicRequest::post("/mcp/check-all", "application/json", None))
                .await,
            Dispatch::Dashboard(DashboardRoute::CheckAll)
        );
    }

    /// A transport failure is a 502 in the caller's own JSON-RPC envelope: the gateway is
    /// fine and the server behind it is not.
    #[tokio::test]
    async fn an_upstream_failure_is_502_in_the_json_rpc_envelope() {
        let routes = RouteTable::documented();
        let transport = canned(Err(TransportError::new("connect refused")));
        let gateway = Gateway { routes: &routes, transport: &transport, lookup: lookup_ok };
        let request = json!({"jsonrpc":"2.0","id":7,"method":"tools/list","params":{}});
        let Dispatch::Answered(answer) = gateway
            .handle(PublicRequest::post("/mcp/files", BOTH, Some(request)))
            .await
        else {
            panic!("the public path must answer")
        };
        assert_eq!(answer.status, 502);
        let body = answer.body.expect("an error body");
        assert_eq!(body["jsonrpc"], json!("2.0"));
        assert_eq!(body["error"]["code"], json!(-32603));
    }
}
