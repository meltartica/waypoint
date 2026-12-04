//! The shared JSON request path: build, send, check the status, parse.
//!
//! Every adapter needs the same four steps, and the one that used to be skipped is
//! the status check. The TS router recorded `null` for a provider's status because
//! the SDK error was swallowed by the router and a bare "exhausted" message was
//! thrown, so a 400/429/500 was never visible anywhere. Here a non-2xx becomes
//! [`AdapterError::Upstream`] carrying the status and the first slice of the body,
//! which is what the request row, the quarantine decision and the operator's error
//! message all read.
//!
//! The body slice is deliberately truncated: a provider's error envelope can be a
//! whole HTML challenge page, and a log line is not the place for it.

use serde_json::Value;
use wp_types::ProviderName;

use crate::adapter::AdapterError;
use crate::http::{HttpRequest, HttpResponse, Transport, TransportError};

/// How much of an error body is kept.
pub const ERROR_BODY_LIMIT: usize = 300;

/// Send a request and read the body as JSON.
///
/// A transport failure and a non-2xx both come back as [`AdapterError`], so an
/// adapter has one `?` and the router has one match.
pub async fn send_json(
    transport: &dyn Transport,
    provider: ProviderName,
    request: HttpRequest,
) -> Result<Value, AdapterError> {
    let response = send(transport, provider, request).await?;
    let text = response
        .text()
        .await
        .map_err(|error| transport_error(provider, error))?;
    parse_json(provider, &text)
}

/// Send a request, mapping the transport and the status.
pub async fn send(
    transport: &dyn Transport,
    provider: ProviderName,
    request: HttpRequest,
) -> Result<HttpResponse, AdapterError> {
    let response = transport
        .send(request)
        .await
        .map_err(|error| transport_error(provider, error))?;
    if !response.is_ok() {
        let status = response.status;
        let body = response
            .text()
            .await
            .unwrap_or_else(|_| String::new());
        return Err(upstream_error(provider, status, &body));
    }
    Ok(response)
}

/// Parse a JSON body, reporting a decode failure rather than panicking.
pub fn parse_json(provider: ProviderName, text: &str) -> Result<Value, AdapterError> {
    serde_json::from_str(text).map_err(|error| {
        AdapterError::decode(
            provider,
            format!("{error} (body starts: {})", truncate(text, 120)),
        )
    })
}

/// A non-2xx as an error, keeping the provider's own message where it has one.
///
/// Both error envelopes are recognised (`{error:{message}}` and `{error:"..."}`),
/// because the useful text differs per provider and inventing a status-only message
/// throws away the one sentence that explains it.
pub fn upstream_error(provider: ProviderName, status: u16, body: &str) -> AdapterError {
    let detail = serde_json::from_str::<Value>(body)
        .ok()
        .and_then(|value| {
            value
                .pointer("/error/message")
                .or_else(|| value.get("error"))
                .or_else(|| value.get("detail"))
                .and_then(|found| found.as_str().map(str::to_owned))
        })
        .unwrap_or_else(|| truncate(body, ERROR_BODY_LIMIT));
    AdapterError::Upstream {
        provider,
        status,
        body: detail,
    }
}

/// Map a transport failure, keeping cancellation distinguishable.
pub fn transport_error(provider: ProviderName, error: TransportError) -> AdapterError {
    match error {
        TransportError::Aborted => AdapterError::Aborted,
        TransportError::Other(detail) => AdapterError::transport(provider, detail),
    }
}

fn truncate(text: &str, limit: usize) -> String {
    let trimmed = text.trim();
    if trimmed.len() <= limit {
        return trimmed.to_owned();
    }
    // Char-boundary safe: slicing at a byte offset inside a multi-byte character
    // panics, and an error path must not panic.
    let mut end = limit;
    while end > 0 && !trimmed.is_char_boundary(end) {
        end -= 1;
    }
    format!("{}…", &trimmed[..end])
}

/// Tests for the error-shaping rules, which are the part every adapter inherits.
#[cfg(test)]
mod tests {
    use super::*;

    /// The status must survive into the error: it is what the request row records
    /// and what the quarantine decision reads.
    #[test]
    fn a_non_2xx_keeps_its_status_and_the_providers_message() {
        let error = upstream_error(
            ProviderName::Openai,
            429,
            r#"{"error":{"message":"rate limited, slow down"}}"#,
        );
        assert_eq!(error.status(), Some(429));
        assert!(error.to_string().contains("rate limited"));
    }

    /// A challenge page is not an error message; it must be truncated, not logged
    /// whole, and must not panic on a multi-byte boundary.
    #[test]
    fn a_long_body_is_truncated_on_a_character_boundary() {
        let body = "你".repeat(400);
        let error = upstream_error(ProviderName::Codex, 403, &body);
        let text = error.to_string();
        assert!(text.len() < 700, "{}", text.len());
    }
}
