//! streamable-HTTP transport: proxy one JSON-RPC message to an upstream endpoint.
//!
//! The TS called `fetch` directly. Here the exchange is behind
//! [`HttpTransportClient`] for the same reason every other outbound call is: the
//! interesting behaviour is what happens to each *shape* of answer — a 202, an SSE
//! frame, a JSON body, or HTML from something that is not an MCP server — and that
//! is worth a test with no socket in it.
//!
//! Three details are the spec's, and each has cost a debugging session somewhere:
//!
//! - `Accept` carries **both** media types, because the server picks. A request that
//!   offers only `application/json` may be answered `406` by a conforming server.
//! - `MCP-Protocol-Version` is sent on every call, not only on `initialize`.
//! - `Mcp-Session-Id` is echoed when the upstream supplied one; a server that wants
//!   sessions answers `initialize` with the header and rejects every later message
//!   that omits it.


use crate::mcp::jsonrpc::JsonRpcMessage;
use crate::mcp::transport::{
    McpServerRecord, Transport, TransportError, TransportReply,
};
use crate::mcp::{PROTOCOL_VERSION, REQUIRED_ACCEPT};

/// The header carrying the negotiated revision.
pub const PROTOCOL_HEADER: &str = "MCP-Protocol-Version";

/// The header carrying the session id the upstream assigned.
pub const SESSION_HEADER: &str = "Mcp-Session-Id";

/// The `Accept` value both media types are sent with.
pub const HTTP_ACCEPT: &str = "application/json, text/event-stream";

/// One request an [`HttpTransportClient`] must perform.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct HttpRequest {
    /// Absolute upstream URL, from the row.
    pub url: String,
    /// Header name/value pairs, in order.
    pub headers: Vec<(String, String)>,
    /// The serialized JSON-RPC message.
    pub body: String,
}

impl HttpRequest {
    /// The value of a header this request carries.
    pub fn header(&self, name: &str) -> Option<&str> {
        self.headers
            .iter()
            .find(|(key, _)| key.eq_ignore_ascii_case(name))
            .map(|(_, value)| value.as_str())
    }
}

/// One answer an [`HttpTransportClient`] produced.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct HttpResponse {
    /// Status code.
    pub status: u16,
    /// Header name/value pairs the client chose to keep.
    pub headers: Vec<(String, String)>,
    /// The body, decoded as text.
    pub body: String,
}

impl HttpResponse {
    /// A response with a status, a content type and a body.
    pub fn new(status: u16, content_type: &str, body: impl Into<String>) -> Self {
        Self {
            status,
            headers: vec![("content-type".to_owned(), content_type.to_owned())],
            body: body.into(),
        }
    }

    /// The value of a header the client kept.
    pub fn header(&self, name: &str) -> Option<&str> {
        self.headers
            .iter()
            .find(|(key, _)| key.eq_ignore_ascii_case(name))
            .map(|(_, value)| value.as_str())
    }

    /// The content type, lowercased, or `""`.
    fn content_type(&self) -> String {
        self.header("content-type").unwrap_or_default().to_ascii_lowercase()
    }
}

/// Performs the HTTP exchange. Implemented by [`ReqwestTransportClient`] here and by
/// a canned client in the tests.
#[allow(async_fn_in_trait)] // awaited in place; never boxed as a `dyn`
pub trait HttpTransportClient {
    /// Perform one request and return the answer, whatever its status.
    async fn post(&self, request: &HttpRequest) -> Result<HttpResponse, TransportError>;
}

/// The streamable-HTTP transport over a client.
#[derive(Debug, Clone)]
pub struct HttpTransport<C: HttpTransportClient> {
    client: C,
}

impl<C: HttpTransportClient> HttpTransport<C> {
    /// Build one over a client.
    pub const fn new(client: C) -> Self {
        Self { client }
    }
}

impl<C: HttpTransportClient> Transport for HttpTransport<C> {
    async fn send(
        &self,
        server: &McpServerRecord,
        message: &JsonRpcMessage,
        session_id: Option<&str>,
    ) -> Result<TransportReply, TransportError> {
        let Some(url) = server.url.as_deref().filter(|url| !url.trim().is_empty()) else {
            return Err(TransportError::unusable(server, "url"));
        };
        let request = HttpRequest {
            url: url.to_owned(),
            headers: request_headers(session_id),
            body: serde_json::to_string(message)
                .map_err(|err| TransportError::new(format!("could not serialize message: {err}")))?,
        };
        let response = self.client.post(&request).await?;
        let new_session = response
            .header(SESSION_HEADER)
            .map(str::to_owned)
            .or_else(|| session_id.map(str::to_owned));

        // 202: accepted, and deliberately no body — there is nothing to answer.
        if response.status == 202 {
            return Ok(TransportReply::accepted(new_session));
        }

        let content_type = response.content_type();
        if content_type.contains("text/event-stream") {
            let body = parse_sse_body(&response.body);
            return Ok(TransportReply { body, session_id: new_session, status: response.status });
        }
        if response.body.trim().is_empty() {
            return Ok(TransportReply { body: None, session_id: new_session, status: response.status });
        }
        match serde_json::from_str::<JsonRpcMessage>(&response.body) {
            Ok(body) => Ok(TransportReply {
                body: Some(body),
                session_id: new_session,
                status: response.status,
            }),
            Err(_) => {
                let head: String = response.body.chars().take(200).collect();
                Err(TransportError::new(format!(
                    "MCP server \"{}\" returned non-JSON: {head}",
                    server.name
                )))
            }
        }
    }
}

/// The header list every upstream call carries.
///
/// `Accept` is built from [`REQUIRED_ACCEPT`] rather than written twice, so the
/// outbound offer and the inbound check cannot disagree about the two media types.
pub fn request_headers(session_id: Option<&str>) -> Vec<(String, String)> {
    let mut headers = vec![
        ("Content-Type".to_owned(), "application/json".to_owned()),
        ("Accept".to_owned(), HTTP_ACCEPT.to_owned()),
        (PROTOCOL_HEADER.to_owned(), PROTOCOL_VERSION.to_owned()),
    ];
    debug_assert!(REQUIRED_ACCEPT.iter().all(|m| HTTP_ACCEPT.contains(m)));
    if let Some(session) = session_id {
        headers.push((SESSION_HEADER.to_owned(), session.to_owned()));
    }
    headers
}

/// The JSON-RPC message inside an SSE body: the first `data:` frame that parses.
///
/// A frame that does not parse is skipped rather than fatal — an MCP server may
/// interleave a progress notification whose payload this gateway does not model.
pub fn parse_sse_body(text: &str) -> Option<JsonRpcMessage> {
    text.lines()
        .filter_map(|line| line.trim().strip_prefix("data:"))
        .find_map(|payload| serde_json::from_str::<JsonRpcMessage>(payload.trim()).ok())
}

/// The real client.
#[derive(Debug, Clone, Default)]
pub struct ReqwestTransportClient {
    client: reqwest::Client,
}

impl ReqwestTransportClient {
    /// Build one over a pre-configured reqwest client.
    pub const fn new(client: reqwest::Client) -> Self {
        Self { client }
    }
}

impl HttpTransportClient for ReqwestTransportClient {
    async fn post(&self, request: &HttpRequest) -> Result<HttpResponse, TransportError> {
        let mut builder = self.client.post(&request.url);
        for (name, value) in &request.headers {
            builder = builder.header(name.as_str(), value.as_str());
        }
        let response = builder
            .body(request.body.clone())
            .send()
            .await
            .map_err(|err| TransportError::new(format!("MCP upstream unreachable: {err}")))?;
        let status = response.status().as_u16();
        let headers = response
            .headers()
            .iter()
            .filter_map(|(name, value)| {
                value
                    .to_str()
                    .ok()
                    .map(|value| (name.as_str().to_owned(), value.to_owned()))
            })
            .collect();
        let body = response
            .text()
            .await
            .map_err(|err| TransportError::new(format!("MCP upstream body unreadable: {err}")))?;
        Ok(HttpResponse { status, headers, body })
    }
}

/// A message the upstream answered with a body, for the tests.
#[cfg(test)]
fn response_message(id: u32) -> JsonRpcMessage {
    JsonRpcMessage::response(
        serde_json::Value::from(id),
        serde_json::json!({"tools": []}),
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::Value;
    use std::sync::Mutex;

    #[derive(Default)]
    struct CannedClient {
        answer: Mutex<Option<HttpResponse>>,
    }

    impl HttpTransportClient for CannedClient {
        async fn post(&self, _request: &HttpRequest) -> Result<HttpResponse, TransportError> {
            Ok(self.answer.lock().unwrap().take().unwrap_or_else(|| {
                HttpResponse::new(500, "text/plain", "no canned answer")
            }))
        }
    }

    fn server() -> McpServerRecord {
        McpServerRecord {
            id: "m1".into(),
            name: "Remote".into(),
            slug: "remote".into(),
            transport: crate::mcp::McpTransportKind::Http,
            command: None,
            args: Vec::new(),
            env: Default::default(),
            url: Some("https://mcp.example.test/mcp".into()),
            enabled: true,
            invocable: true,
        }
    }

    /// **The invariant.** The outbound offer includes both media types and the
    /// protocol version, because a conforming server may answer 406 otherwise.
    #[test]
    fn the_outbound_accept_offers_both_media_types() {
        let headers = request_headers(None);
        let accept = headers
            .iter()
            .find(|(name, _)| name == "Accept")
            .map(|(_, value)| value.clone())
            .expect("an Accept header");
        assert!(crate::mcp::accept_allows(&accept), "{accept}");
        assert!(headers.iter().any(|(name, value)| name == PROTOCOL_HEADER && value == PROTOCOL_VERSION));
        assert!(!headers.iter().any(|(name, _)| name == SESSION_HEADER), "no session yet");
    }

    /// A 202 is accepted-with-no-body and carries the new session id forward; an
    /// SSE answer is unwrapped from its `data:` frame.
    #[tokio::test]
    async fn a_202_carries_no_body_and_an_sse_answer_is_unwrapped() {
        let client = CannedClient::default();
        let transport = HttpTransport::new(client);
        let message = JsonRpcMessage::request(1, "initialize", Value::Null);

        *transport.client.answer.lock().unwrap() = Some(HttpResponse {
            status: 202,
            headers: vec![(SESSION_HEADER.to_owned(), "abc123".to_owned())],
            body: String::new(),
        });
        let reply = transport.send(&server(), &message, None).await.expect("accepted");
        assert!(reply.is_accepted());
        assert_eq!(reply.session_id.as_deref(), Some("abc123"));
        assert!(reply.body.is_none());

        let framed = format!("event: message\ndata: {}\n\n", serde_json::to_string(&response_message(1)).unwrap());
        *transport.client.answer.lock().unwrap() =
            Some(HttpResponse::new(200, "text/event-stream; charset=utf-8", framed));
        let reply = transport.send(&server(), &message, Some("abc123")).await.expect("framed");
        assert_eq!(reply.result(), Some(&serde_json::json!({"tools": []})));
        assert_eq!(reply.session_id.as_deref(), Some("abc123"), "the session is echoed");
    }

    /// HTML from something that is not an MCP server names the server and the
    /// first bytes, instead of a bare "parse error" pointing at nothing.
    #[tokio::test]
    async fn a_non_json_body_is_an_error_that_names_the_server() {
        let client = CannedClient::default();
        let transport = HttpTransport::new(client);
        *transport.client.answer.lock().unwrap() =
            Some(HttpResponse::new(200, "text/html", "<html>proxy page</html>"));
        let error = transport
            .send(&server(), &JsonRpcMessage::request(1, "initialize", Value::Null), None)
            .await
            .expect_err("html is not an MCP answer");
        assert!(error.message.contains("Remote") && error.message.contains("<html>"));
    }
}
