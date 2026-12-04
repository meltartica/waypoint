//! The socket layer: `reqwest` over `native-tls`, behind a two-method trait.
//!
//! Also holds the two response shapes the CLI decodes ([`HttpResponse`], and
//! [`Session`], the token pair `/auth/login` and `/auth/refresh` return), so the
//! module is "the wire", not only "the socket". One module down from
//! [`crate::client`], which owns the session and the renewal decision: [`Transport`]
//! is object-safe (the futures are boxed), so a command holds an `Arc<dyn Transport>`
//! and a test substitutes [`fake::FakeTransport`].
//!
//! `native-tls`, never `rustls-tls` (`docs/rust-porting-guide.md` §3): rustls pulls
//! `ring`, whose build script compiles C, and this environment cannot run a C
//! compiler from inside a build script. On Windows native-tls is schannel.
//!
//! Streaming hands over **raw text chunks**, not framed events: framing is the
//! consumer's protocol (SSE for chat, see [`crate::commands::chat`]), and a transport
//! that buffered until it saw a whole frame is the bug that makes a "streaming"
//! client print everything at once.

use std::future::Future;
use std::pin::Pin;

use anyhow::Result;

use crate::config::Secret;

/// The two methods the dashboard API needs from a CLI.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Method {
    /// Read.
    Get,
    /// Write.
    Post,
}

impl Method {
    /// Uppercase form, for a transport that wants a string.
    pub const fn as_str(self) -> &'static str {
        match self {
            Method::Get => "GET",
            Method::Post => "POST",
        }
    }
}

/// One request, reduced to what the CLI actually sends.
///
/// `Debug` is hand-written: the bearer is a [`Secret`], and a request is exactly
/// the kind of value that ends up quoted inside an error message.
#[derive(Clone)]
pub struct HttpRequest {
    /// Verb.
    pub method: Method,
    /// Path only, e.g. `/accounts`. The base URL lives on the transport.
    pub path: String,
    /// `Authorization: Bearer ...`, attached by [`crate::client::Client`].
    pub bearer: Option<Secret>,
    /// JSON body, when there is one.
    pub body: Option<serde_json::Value>,
}

impl std::fmt::Debug for HttpRequest {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("HttpRequest")
            .field("method", &self.method)
            .field("path", &self.path)
            .field("body", &self.body)
            .finish_non_exhaustive()
    }
}

impl HttpRequest {
    /// A `GET`.
    pub fn get(path: impl Into<String>) -> Self {
        HttpRequest { method: Method::Get, path: path.into(), bearer: None, body: None }
    }

    /// A `POST`.
    pub fn post(path: impl Into<String>) -> Self {
        HttpRequest { method: Method::Post, path: path.into(), bearer: None, body: None }
    }

    /// Attach a JSON body.
    pub fn with_body(mut self, body: serde_json::Value) -> Self {
        self.body = Some(body);
        self
    }

    /// Attach a bearer token.
    pub fn with_bearer(mut self, token: Option<Secret>) -> Self {
        self.bearer = token;
        self
    }
}

/// A complete response. The body stays text so an HTML error page from a proxy is
/// still renderable instead of becoming a decode failure.
#[derive(Debug, Clone)]
pub struct HttpResponse {
    /// HTTP status.
    pub status: u16,
    /// Raw body.
    pub body: String,
}

impl HttpResponse {
    /// True for 2xx.
    pub fn is_success(&self) -> bool {
        (200..300).contains(&self.status)
    }
}

/// Tokens minted by `/auth/login` and `/auth/refresh`.
#[derive(Debug, Clone, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Session {
    /// Bearer for the dashboard API.
    pub access_token: String,
    /// Used once, by the next renewal.
    pub refresh_token: String,
}

/// The reading end of a streaming response: raw text chunks, in arrival order.
pub type SseStream = tokio::sync::mpsc::Receiver<String>;

/// A streaming response that has not started producing yet.
#[derive(Debug)]
pub struct SseStart {
    /// Status of the opening response. A 401 here is renewable exactly like a
    /// buffered one.
    pub status: u16,
    /// Chunks.
    pub frames: SseStream,
}

/// One HTTP round trip.
pub trait Transport: Send + Sync {
    /// Perform a request and read the whole body.
    fn send<'a>(
        &'a self,
        request: HttpRequest,
    ) -> Pin<Box<dyn Future<Output = Result<HttpResponse>> + Send + 'a>>;

    /// Start a request whose body arrives as text chunks.
    fn stream<'a>(
        &'a self,
        request: HttpRequest,
    ) -> Pin<Box<dyn Future<Output = Result<SseStart>> + Send + 'a>>;
}

/// The real transport: `reqwest` against one gateway.
pub struct HttpTransport {
    http: reqwest::Client,
    base_url: String,
}

impl HttpTransport {
    /// Build a transport pointed at `base_url`. A **connect** timeout only: a total
    /// request timeout would cut a chat stream off mid-sentence.
    pub fn new(base_url: impl Into<String>) -> Result<Self> {
        let http = reqwest::Client::builder()
            .connect_timeout(std::time::Duration::from_secs(10))
            .user_agent(concat!("waypoint-cli/", env!("CARGO_PKG_VERSION")))
            .build()?;
        Ok(HttpTransport { http, base_url: base_url.into() })
    }

    fn build(&self, request: &HttpRequest) -> reqwest::RequestBuilder {
        let url = format!("{}{}", self.base_url.trim_end_matches('/'), request.path);
        let mut builder = self.http.request(method_of(request.method), url);
        if let Some(bearer) = &request.bearer {
            builder = builder.bearer_auth(bearer.expose());
        }
        if let Some(body) = &request.body {
            builder = builder.json(body);
        }
        builder
    }
}

fn method_of(method: Method) -> reqwest::Method {
    match method {
        Method::Get => reqwest::Method::GET,
        Method::Post => reqwest::Method::POST,
    }
}

impl Transport for HttpTransport {
    fn send<'a>(
        &'a self,
        request: HttpRequest,
    ) -> Pin<Box<dyn Future<Output = Result<HttpResponse>> + Send + 'a>> {
        Box::pin(async move {
            let response = self.build(&request).send().await.map_err(|err| {
                // The path, never the bearer: an error is printed, and a token in
                // an error message is a token in a log.
                anyhow::anyhow!("{} {}: {err}", request.method.as_str(), request.path)
            })?;
            let status = response.status().as_u16();
            let body = response.text().await.unwrap_or_default();
            Ok(HttpResponse { status, body })
        })
    }

    fn stream<'a>(
        &'a self,
        request: HttpRequest,
    ) -> Pin<Box<dyn Future<Output = Result<SseStart>> + Send + 'a>> {
        Box::pin(async move {
            let mut response = self
                .build(&request)
                .send()
                .await
                .map_err(|err| anyhow::anyhow!("{} {}: {err}", request.method.as_str(), request.path))?;
            let status = response.status().as_u16();
            let (sender, frames) = tokio::sync::mpsc::channel(64);

            if !response.status().is_success() {
                // A refusal carries no stream. Its body is handed over as one
                // chunk so the caller renders it through the same path as a
                // mid-stream error frame.
                let body = response.text().await.unwrap_or_default();
                let _ = sender.send(body).await;
                return Ok(SseStart { status, frames });
            }

            // Read on a task so the caller starts printing on the first frame
            // instead of on the last one. An error ends the read: what arrived is
            // still rendered, and the missing `[DONE]` is what says "truncated".
            tokio::spawn(async move {
                while let Ok(Some(chunk)) = response.chunk().await {
                    let text = String::from_utf8_lossy(&chunk).into_owned();
                    if sender.send(text).await.is_err() {
                        break;
                    }
                }
            });
            Ok(SseStart { status, frames })
        })
    }
}

/// Scripted HTTP doubles, so the whole suite runs with no server and no network. Here
/// rather than in `tests/` because several modules' unit tests need them and an
/// integration test could not reach this crate's private surface.
#[cfg(test)]
pub(crate) mod fake {
    use std::future::Future;
    use std::pin::Pin;
    use std::sync::{Arc, Mutex};

    use super::{HttpRequest, HttpResponse, SseStart, Transport};

    /// A transport that answers from a closure and records every request. Cloneable
    /// so a test keeps a handle to the log after the client took its own.
    #[derive(Clone)]
    pub(crate) struct FakeTransport {
        inner: Arc<FakeInner>,
    }

    struct FakeInner {
        handler: Box<dyn Fn(&HttpRequest) -> HttpResponse + Send + Sync>,
        log: Mutex<Vec<HttpRequest>>,
    }

    impl FakeTransport {
        /// Build a transport from a per-request handler.
        pub(crate) fn new(handler: impl Fn(&HttpRequest) -> HttpResponse + Send + Sync + 'static) -> Self {
            FakeTransport {
                inner: Arc::new(FakeInner { handler: Box::new(handler), log: Mutex::new(Vec::new()) }),
            }
        }

        /// `METHOD /path` for each request, in order.
        pub(crate) fn calls(&self) -> Vec<String> {
            let log = self.inner.log.lock().expect("fake log");
            log.iter().map(|r| format!("{} {}", r.method.as_str(), r.path)).collect()
        }

        /// How many requests went to `path`.
        pub(crate) fn count(&self, path: &str) -> usize {
            let log = self.inner.log.lock().expect("fake log");
            log.iter().filter(|r| r.path == path).count()
        }

        /// The bearer each request carried, in order. `None` for an anonymous one.
        pub(crate) fn bearers(&self) -> Vec<Option<String>> {
            let log = self.inner.log.lock().expect("fake log");
            log.iter().map(|r| r.bearer.as_ref().map(|b| b.expose().to_owned())).collect()
        }
    }

    impl Transport for FakeTransport {
        fn send<'a>(
            &'a self,
            request: HttpRequest,
        ) -> Pin<Box<dyn Future<Output = anyhow::Result<HttpResponse>> + Send + 'a>> {
            Box::pin(async move {
                self.inner.log.lock().expect("fake log").push(request.clone());
                // Yield so concurrent callers actually interleave: the
                // single-flight test proves nothing if the first caller runs to
                // completion before the second one starts.
                tokio::task::yield_now().await;
                Ok((self.inner.handler)(&request))
            })
        }

        fn stream<'a>(
            &'a self,
            request: HttpRequest,
        ) -> Pin<Box<dyn Future<Output = anyhow::Result<SseStart>> + Send + 'a>> {
            Box::pin(async move {
                self.inner.log.lock().expect("fake log").push(request.clone());
                let response = (self.inner.handler)(&request);
                let (sender, frames) = tokio::sync::mpsc::channel(1);
                drop(sender);
                Ok(SseStart { status: response.status, frames })
            })
        }
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    use crate::config::Secret;

    /// A request is what an error message quotes, so its `Debug` must not carry the
    /// bearer: the manual impl exists for this alone, and a `derive` would reintroduce
    /// the leak.
    #[test]
    fn a_request_debug_never_prints_the_bearer() {
        let request = HttpRequest::get("/accounts").with_bearer(Some(Secret::new("sk-live-1")));
        assert!(!format!("{request:?}").contains("sk-live-1"));
    }
}
