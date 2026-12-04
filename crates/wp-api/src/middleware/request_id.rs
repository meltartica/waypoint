//! One id per request, on the request and on the response.
//!
//! Ported from the `requestId` half of `packages/utils/src/logger.ts`. It exists so
//! that three otherwise unrelated records can be correlated: the access log line,
//! the usage row's attribution, and a coarse audit entry. Without it, "which request
//! wrote this row" is a timestamp comparison.
//!
//! An inbound `x-request-id` is **honoured** when it looks like an id, because a
//! proxy or a client SDK that already assigns one has a better view of the whole
//! call chain than this process does. It is bounded and sanitised, though: the value
//! reaches a log line and a response header, so an unbounded or non-printable one is
//! a log-injection vector rather than an id.

use axum::extract::Request;
use axum::http::{header, HeaderValue};
use axum::middleware::Next;
use axum::response::Response;

/// The header, and the extension key.
pub const HEADER: &str = "x-request-id";

/// The longest inbound id that is honoured. A correlation id is a short token; 128
/// bytes leaves room for a UUID plus a prefix and refuses anything log-sized.
pub const MAX_LEN: usize = 128;

/// The request's id, in the request extensions and readable by later layers.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RequestId(pub String);

impl std::fmt::Display for RequestId {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.0)
    }
}

/// Whether an inbound value may be reused.
///
/// Printable ASCII, non-empty and short. Anything else is replaced rather than
/// escaped: an id is not worth a sanitiser, and a value that needed escaping is an
/// attempt to write into a log line.
pub fn acceptable(raw: &str) -> bool {
    !raw.is_empty()
        && raw.len() <= MAX_LEN
        && raw.bytes().all(|byte| byte.is_ascii_graphic())
}

/// Attach an id to the request and the response.
pub async fn attach(mut request: Request, next: Next) -> Response {
    let inbound = request
        .headers()
        .get(HEADER)
        .and_then(|value| value.to_str().ok())
        .map(str::trim)
        .filter(|value| acceptable(value))
        .map(str::to_owned);
    let id = inbound.unwrap_or_else(|| uuid::Uuid::new_v4().to_string());
    request.extensions_mut().insert(RequestId(id.clone()));
    let mut response = next.run(request).await;
    if let Ok(value) = HeaderValue::from_str(&id) {
        response.headers_mut().insert(header::HeaderName::from_static(HEADER), value);
    }
    response
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::body::Body;
    use axum::http::StatusCode;
    use axum::routing::get;
    use axum::Router;
    use tower::ServiceExt as _;

    fn app() -> Router {
        Router::new()
            .route("/", get(|| async { StatusCode::OK }))
            .layer(axum::middleware::from_fn(attach))
    }

    /// An inbound id is honoured, so a proxy's correlation id survives this hop.
    #[tokio::test]
    async fn an_inbound_id_is_honoured_and_echoed() {
        let response = app()
            .oneshot(
                Request::builder()
                    .uri("/")
                    .header(HEADER, "abc-123")
                    .body(Body::empty())
                    .expect("request"),
            )
            .await
            .expect("response");
        assert_eq!(response.headers().get(HEADER).expect("header"), "abc-123");
    }

    /// A missing or unusable id is replaced. Reusing a value that needs escaping
    /// would put whatever a client sent into a log line verbatim.
    #[tokio::test]
    async fn a_missing_or_unusable_id_is_replaced() {
        let cases: [Option<String>; 4] = [
            None,
            Some("a b".to_owned()),
            Some("has a space".to_owned()),
            Some("x".repeat(MAX_LEN + 1)),
        ];
        for inbound in cases {
            let mut builder = Request::builder().uri("/");
            if let Some(value) = inbound {
                builder = builder.header(HEADER, value);
            }
            let response = app()
                .oneshot(builder.body(Body::empty()).expect("request"))
                .await
                .expect("response");
            let id = response
                .headers()
                .get(HEADER)
                .and_then(|value| value.to_str().ok())
                .expect("an id was generated");
            assert!(acceptable(id), "the replacement must itself be acceptable: {id:?}");
        }
    }
}
