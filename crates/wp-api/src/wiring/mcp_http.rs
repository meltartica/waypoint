//! The streamable-HTTP MCP client.
//!
//! `wp-features` ships [`ReqwestTransportClient`] — a client that sends the spec's
//! required `Accept: application/json, text/event-stream`, unwraps an SSE answer and
//! treats a 202 as "accepted, no body". This file owns the construction and the one
//! deadline the per-request transport does not carry.
//!
//! ## One client per process, not per request
//!
//! Every MCP call is a `POST` to a registered URL, and a fresh `reqwest::Client` per
//! call would open a fresh connection pool per call. The client lives in the state for
//! that reason — the same reason the provider transport does.

use std::time::Duration;

pub use wp_features::mcp::http::ReqwestTransportClient;

/// The per-call deadline. A model invoking a tool is waiting on this answer, and the
/// agent loop has a five-round ceiling, so one slow server must not consume the round.
pub const MCP_HTTP_TIMEOUT_MS: u64 = 30_000;

/// Build the shared client.
pub fn client() -> ReqwestTransportClient {
    let http = reqwest::Client::builder()
        .timeout(Duration::from_millis(MCP_HTTP_TIMEOUT_MS))
        .build()
        .unwrap_or_default();
    ReqwestTransportClient::new(http)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The deadline is bounded and matches the stdio ceiling: the two transports must
    /// not disagree about how long a tool call may take, or a server registered one way
    /// would look healthy and one registered the other way would look dead.
    #[test]
    fn the_http_deadline_matches_the_stdio_ceiling() {
        assert_eq!(MCP_HTTP_TIMEOUT_MS, 30_000);
        assert_eq!(
            MCP_HTTP_TIMEOUT_MS / 1000,
            wp_features::mcp::stdio::STDIO_TIMEOUT.as_secs()
        );
        let _ = client();
    }
}
