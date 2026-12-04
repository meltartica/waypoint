//! The webhook delivery seam: one signed POST, with a hard deadline.
//!
//! Ported from `deliver` in `apps/api/src/services/webhooks.ts`. The policy is in
//! `wp-features` and the absences are the design: **one attempt**, no retry ladder,
//! never auto-disabled, and `last_status: null` means "never got a response" rather
//! than a fake `0`. This file owns the client and its deadline.
//!
//! ## The deadline is what keeps delivery off the request path
//!
//! `notify()` is fire-and-forget, so a stalled receiver must not hold the queue that a
//! busy instance is filling. [`wp_features::hooks::deliver::DELIVERY_TIMEOUT_MS`] is
//! five seconds, which is long enough for a real receiver and short enough that a dead
//! one costs a handful of queued entries rather than a backlog.
//!
//! ## The signature travels as a header, and the body is the raw body
//!
//! `X-Waypoint-Signature: sha256=<hex over the raw body>`. Signing a re-serialised
//! body would make every receiver's verification fail on key order — so the text this
//! client sends is the text that was signed, unmodified.

use std::time::Duration;

pub use wp_features::hooks::deliver::{DeliveryReply, WebhookHttp};

use wp_features::hooks::deliver::DELIVERY_TIMEOUT_MS;

/// The delivery client.
#[derive(Clone)]
pub struct WebhookClient {
    inner: wp_features::hooks::deliver::ReqwestWebhookHttp,
}

impl WebhookClient {
    /// Build it with the documented deadline.
    pub fn new() -> Self {
        let http = reqwest::Client::builder()
            .timeout(Duration::from_millis(DELIVERY_TIMEOUT_MS))
            .build()
            .unwrap_or_default();
        Self { inner: wp_features::hooks::deliver::ReqwestWebhookHttp::new(http) }
    }
}

impl Default for WebhookClient {
    fn default() -> Self {
        Self::new()
    }
}

impl WebhookHttp for WebhookClient {
    async fn post(
        &self,
        url: &str,
        headers: &[(String, String)],
        body: &str,
    ) -> Result<DeliveryReply, String> {
        self.inner.post(url, headers, body).await
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The deadline is the one the crate documents, and it is bounded: an unbounded
    /// delivery would let a dead receiver pin an entry (and a socket) for as long as
    /// the process runs.
    #[test]
    fn the_delivery_deadline_is_finite_and_shared() {
        assert_eq!(DELIVERY_TIMEOUT_MS, 5_000);
        let _ = WebhookClient::new();
    }
}
