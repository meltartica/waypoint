//! The shared HTTP client, as a trait the tests can replace.
//!
//! Every adapter talks to the outside world through [`Transport`] and nothing
//! else. That is the seam the repository rule needs: a test can assert the exact
//! method, URL, headers and body of every provider's request, and every router
//! invariant can be driven, with no network, credential or Docker.
//!
//! Two decisions worth naming:
//!
//! - **`native-tls`, never `rustls-tls`.** `rustls` pulls `ring`, whose build
//!   script compiles C, and in this environment `cl.exe` cannot spawn its own
//!   front-end from inside a cargo build script. On Windows native-tls is
//!   schannel: no C compiler at build time at all.
//! - **The body can be a stream.** SSE and NDJSON have to be parsed as they
//!   arrive; buffering the whole body first is precisely the "the answer appeared
//!   all at once at the end" bug that the streaming work exists to remove.
//!
//! Cancellation travels as a [`CancellationToken`] on the request, so a hung-up
//! caller stops the upstream generation rather than only stopping the read.

use bytes::Bytes;
use futures::Stream;
use std::pin::Pin;
use std::sync::Arc;
use tokio_util::sync::CancellationToken;

pub mod client;
pub mod json;
pub mod sse;

/// A boxed future, so trait methods stay object-safe without a macro crate.
pub type BoxFuture<'a, T> = Pin<Box<dyn std::future::Future<Output = T> + Send + 'a>>;

/// A boxed byte stream, as a response body.
pub type ByteStream = Pin<Box<dyn Stream<Item = Result<Bytes, TransportError>> + Send + 'static>>;

pub use client::ReqwestTransport;

/// The methods a provider call needs.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Method {
    /// A catalogue or metadata read.
    Get,
    /// An inference or token exchange.
    Post,
}

/// One outbound request, fully formed.
///
/// Built by an adapter, which means the test seam sees exactly what the provider
/// would see — the URL with its query parameters included.
#[derive(Debug, Clone)]
pub struct HttpRequest {
    /// GET or POST.
    pub method: Method,
    /// Absolute URL, query string included.
    pub url: String,
    /// Headers in the order they were added.
    pub headers: Vec<(String, String)>,
    /// The JSON body, already serialized.
    pub body: Option<Vec<u8>>,
    /// Stops the request and its body when the caller hangs up.
    pub cancel: Option<CancellationToken>,
}

impl HttpRequest {
    /// A GET.
    pub fn get(url: impl Into<String>) -> Self {
        Self {
            method: Method::Get,
            url: url.into(),
            headers: Vec::new(),
            body: None,
            cancel: None,
        }
    }

    /// A POST with a JSON body.
    pub fn json(url: impl Into<String>, body: &serde_json::Value) -> Self {
        let mut request = Self {
            method: Method::Post,
            url: url.into(),
            headers: Vec::new(),
            body: Some(body.to_string().into_bytes()),
            cancel: None,
        };
        request = request.header("Content-Type", "application/json");
        request
    }

    /// Add a header.
    pub fn header(mut self, name: &str, value: impl Into<String>) -> Self {
        self.headers.push((name.to_owned(), value.into()));
        self
    }

    /// Add every header from a list.
    pub fn headers(mut self, headers: Vec<(String, String)>) -> Self {
        self.headers.extend(headers);
        self
    }

    /// Attach the caller's cancellation.
    pub fn with_cancel(mut self, cancel: Option<CancellationToken>) -> Self {
        self.cancel = cancel;
        self
    }

    /// The body as text, for the error path and for tests.
    pub fn body_text(&self) -> Option<String> {
        self.body
            .as_ref()
            .map(|bytes| String::from_utf8_lossy(bytes).into_owned())
    }
}

/// A response body: already in memory, or still arriving.
pub enum Body {
    /// A small response read whole (an error envelope, a token exchange).
    Buffered(Vec<u8>),
    /// A streamed response (SSE, NDJSON, a large JSON catalogue).
    Stream(ByteStream),
}

impl std::fmt::Debug for Body {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Body::Buffered(bytes) => write!(f, "Buffered({} bytes)", bytes.len()),
            Body::Stream(_) => f.write_str("Stream(..)"),
        }
    }
}

/// A response, before the adapter has looked at it.
#[derive(Debug)]
pub struct HttpResponse {
    /// The upstream status.
    pub status: u16,
    /// The body.
    pub body: Body,
}

impl HttpResponse {
    /// A buffered response.
    pub fn buffered(status: u16, body: Vec<u8>) -> Self {
        Self {
            status,
            body: Body::Buffered(body),
        }
    }

    /// True for a 2xx.
    pub fn is_ok(&self) -> bool {
        (200..300).contains(&self.status)
    }

    /// Take the body as a byte stream, whatever shape it arrived in.
    ///
    /// A buffered body becomes a one-item stream so the parsers have exactly one
    /// code path: two of them is how a provider ends up handled differently in
    /// `chat()` and `stream()`.
    pub fn into_byte_stream(self) -> ByteStream {
        match self.body {
            Body::Buffered(bytes) => Box::pin(futures::stream::once(async move { Ok(Bytes::from(bytes)) })),
            Body::Stream(stream) => stream,
        }
    }

    /// Read the whole body as text, when it is already in memory or small.
    pub async fn text(self) -> Result<String, TransportError> {
        match self.body {
            Body::Buffered(bytes) => Ok(String::from_utf8_lossy(&bytes).into_owned()),
            Body::Stream(stream) => {
                use futures::StreamExt;
                let mut out = Vec::new();
                futures::pin_mut!(stream);
                while let Some(chunk) = stream.next().await {
                    out.extend_from_slice(&chunk?);
                }
                Ok(String::from_utf8_lossy(&out).into_owned())
            }
        }
    }
}

/// Why a transport call failed.
#[derive(Debug, Clone, thiserror::Error)]
pub enum TransportError {
    /// The caller hung up.
    #[error("aborted")]
    Aborted,
    /// Anything else: DNS, TLS, a reset, a half-closed body.
    #[error("{0}")]
    Other(String),
}

/// Where bytes reach the outside world.
pub trait Transport: Send + Sync {
    /// Perform one request.
    fn send(&self, request: HttpRequest) -> BoxFuture<'static, Result<HttpResponse, TransportError>>;
}

/// The clock, so latency and token expiry are testable without sleeping.
pub trait Clock: Send + Sync {
    /// Wall-clock seconds since the Unix epoch.
    fn now_unix(&self) -> i64;
    /// Monotonic milliseconds, for a request's latency.
    fn now_ms(&self) -> u64;
}

/// The real clock.
#[derive(Debug, Clone, Copy, Default)]
pub struct SystemClock;

impl Clock for SystemClock {
    fn now_unix(&self) -> i64 {
        chrono::Utc::now().timestamp()
    }

    fn now_ms(&self) -> u64 {
        use std::time::{SystemTime, UNIX_EPOCH};
        SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|elapsed| elapsed.as_millis() as u64)
            .unwrap_or(0)
    }
}

/// Join a base URL and a path without doubling or dropping the separator.
pub fn join_url(base: &str, path: &str) -> String {
    let base = base.trim_end_matches('/');
    if path.is_empty() {
        return base.to_owned();
    }
    if path.starts_with('/') {
        format!("{base}{path}")
    } else {
        format!("{base}/{path}")
    }
}

/// Append query parameters, percent-encoding them.
///
/// Hand-rolled rather than pulled from a crate: the only parameters in this crate
/// are a version string, an API key and `alt=sse`, and a query builder would be a
/// dependency for three literals.
pub fn with_query(url: &str, params: &[(&str, &str)]) -> String {
    let mut out = url.to_owned();
    let mut separator = if url.contains('?') { '&' } else { '?' };
    for (name, value) in params {
        out.push(separator);
        out.push_str(&encode(name));
        out.push('=');
        out.push_str(&encode(value));
        separator = '&';
    }
    out
}

/// Percent-encode everything outside the unreserved set.
fn encode(value: &str) -> String {
    let mut out = String::with_capacity(value.len());
    for byte in value.bytes() {
        match byte {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => {
                out.push(byte as char)
            }
            _ => out.push_str(&format!("%{byte:02X}")),
        }
    }
    out
}

/// Share one transport across every adapter.
pub type SharedTransport = Arc<dyn Transport>;

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn joining_a_url_never_doubles_or_drops_a_separator() {
        assert_eq!(join_url("https://api.openai.com/v1/", "/models"), "https://api.openai.com/v1/models");
        assert_eq!(join_url("https://api.openai.com/v1", "models"), "https://api.openai.com/v1/models");
        assert_eq!(join_url("https://x.dev", "/a/b"), "https://x.dev/a/b");
    }

    /// The key is a credential: it must be encoded, and `?` must not appear twice.
    #[test]
    fn query_parameters_are_encoded_and_appended_to_an_existing_query() {
        let url = with_query("https://x.dev/v1/models", &[("key", "a+b/c")]);
        assert_eq!(url, "https://x.dev/v1/models?key=a%2Bb%2Fc");
        let more = with_query(&url, &[("alt", "sse")]);
        assert_eq!(more, "https://x.dev/v1/models?key=a%2Bb%2Fc&alt=sse");
    }
}
