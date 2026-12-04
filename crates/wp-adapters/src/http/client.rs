//! The production transport: one `reqwest` client with native TLS.
//!
//! Split out of [`crate::http`] for the 300-line budget, and because the choice of TLS
//! stack is the one decision there that a reader must not have to hunt for:
//!
//! **`native-tls`, never `rustls-tls`.** `rustls` pulls `ring`, whose build script
//! compiles C through `cc-rs`, and in this environment `cl.exe` cannot spawn its own
//! front-end (`c1.dll`) from inside a cargo build script — which fails the whole
//! workspace build. On Windows native-tls is schannel: no C compiler at build time at
//! all.
//!
//! The body is always a stream, never a buffered read: SSE and NDJSON have to be parsed as
//! they arrive, and buffering first is exactly the "the answer appeared all at once at the
//! end" bug the streaming work exists to remove. Cancellation rides on the request, so a
//! hung-up caller stops the upstream generation rather than only stopping the read.

use bytes::Bytes;
use tokio_util::sync::CancellationToken;

use crate::http::{Body, BoxFuture, HttpRequest, HttpResponse, Method, Transport, TransportError};

/// A `reqwest` client with native TLS.
#[derive(Debug, Clone)]
pub struct ReqwestTransport {
    client: reqwest::Client,
}

impl ReqwestTransport {
    /// Build the production transport.
    pub fn new() -> Self {
        Self {
            client: reqwest::Client::builder()
                // A gateway holds a stream open for as long as the model thinks;
                // the idle timeout has to be generous or a slow reasoning model
                // looks like a dead provider.
                .connect_timeout(std::time::Duration::from_secs(15))
                .build()
                .unwrap_or_default(),
        }
    }
}

impl Default for ReqwestTransport {
    fn default() -> Self {
        Self::new()
    }
}

impl Transport for ReqwestTransport {
    fn send(&self, request: HttpRequest) -> BoxFuture<'static, Result<HttpResponse, TransportError>> {
        let client = self.client.clone();
        Box::pin(async move {
            let method = match request.method {
                Method::Get => reqwest::Method::GET,
                Method::Post => reqwest::Method::POST,
            };
            let mut builder = client.request(method, &request.url);
            for (name, value) in &request.headers {
                builder = builder.header(name, value);
            }
            if let Some(body) = request.body {
                builder = builder.body(body);
            }
            let cancel = request.cancel.clone();
            let sent = builder.send();
            let response = match cancel.clone() {
                Some(token) => tokio::select! {
                    result = sent => result,
                    () = token.cancelled() => return Err(TransportError::Aborted),
                },
                None => sent.await,
            }
            .map_err(|error| TransportError::Other(error.to_string()))?;

            let status = response.status().as_u16();
            let mut incoming = response.bytes_stream();
            let body = async_stream::stream! {
                use futures::StreamExt;
                loop {
                    if cancel.as_ref().is_some_and(CancellationToken::is_cancelled) {
                        yield Err(TransportError::Aborted);
                        return;
                    }
                    match incoming.next().await {
                        Some(Ok(chunk)) => yield Ok(chunk),
                        Some(Err(error)) => {
                            yield Err(TransportError::Other(error.to_string()));
                            return;
                        }
                        None => return,
                    }
                }
            };
            Ok(HttpResponse {
                status,
                body: Body::Stream(Box::pin(body)),
            })
        })
    }
}
/// The `reqwest` body stream, wrapped so a cancellation ends it.
///
/// A free function rather than an inline block: the two cancellation checks (before the
/// request, and between chunks) then read as one rule instead of two.
pub fn body_stream(
    incoming: impl futures::Stream<Item = Result<Bytes, reqwest::Error>> + Send + 'static,
    cancel: Option<CancellationToken>,
) -> crate::http::ByteStream {
    Box::pin(async_stream::stream! {
        use futures::StreamExt;
        futures::pin_mut!(incoming);
        loop {
            if cancel.as_ref().is_some_and(CancellationToken::is_cancelled) {
                yield Err(TransportError::Aborted);
                return;
            }
            match incoming.next().await {
                Some(Ok(chunk)) => yield Ok(chunk),
                Some(Err(error)) => {
                    yield Err(TransportError::Other(error.to_string()));
                    return;
                }
                None => return,
            }
        }
    })
}
