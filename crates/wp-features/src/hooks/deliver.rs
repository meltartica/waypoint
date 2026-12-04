//! One attempt, no retry ladder, never auto-disabled.
//!
//! Ported from `deliver`/`record` in `services/webhooks.ts`, and the absences are the design:
//!
//! - **One attempt.** A retry ladder is a queue, a backoff policy and a poison-message
//!   question — three things this feature does not have, for an alert whose value is that it
//!   arrives *now*. The next occurrence of the same condition produces the next alert.
//! - **Never auto-disabled.** Disabling after N failures turns alerting off exactly when
//!   things are broken. `failure_count` is surfaced and the operator decides; the count
//!   resets on success **and** on a URL edit, because a fixed URL deserves a clean slate.
//! - **`last_status: null` means never got a response**, deliberately distinct from a real
//!   status. A dead endpoint and an endpoint that answered 500 are different problems, and
//!   only one of them is fixed by restarting the receiver — so a transport error records
//!   `None`, never a fake `0`.
//!
//! Delivery never touches the request path: the caller dispatches fire-and-forget onto a
//! small queue, and the hard timeout here is what keeps a stalled receiver from holding that
//! queue.

use crate::hooks::sign::signed_headers;
use crate::hooks::{WebhookEventType, WebhookTarget};

/// How long one delivery may take before it is abandoned.
pub const DELIVERY_TIMEOUT_MS: u64 = 5_000;

/// The default dedupe window: a floor between two alerts that share a key.
pub const DEFAULT_DEDUPE_MS: u64 = 60_000;

/// One HTTP answer from a receiver.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DeliveryReply {
    /// Status code.
    pub status: u16,
    /// The body, kept only so an error message can quote its head.
    pub body: String,
}

/// Performs the POST. The seam that makes "a failure is recorded, never hidden" testable
/// without a receiver.
#[allow(async_fn_in_trait)] // awaited in place; never boxed as a `dyn`
pub trait WebhookHttp {
    /// POST `body` with `headers`, or explain why no answer came back.
    async fn post(
        &self,
        url: &str,
        headers: &[(String, String)],
        body: &str,
    ) -> Result<DeliveryReply, String>;
}

/// What one attempt produced, in the shape the row stores.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WebhookDelivery {
    /// Whether the receiver answered 2xx.
    pub ok: bool,
    /// The status, or `None` when the attempt never got a response.
    pub status: Option<u16>,
    /// The error text, for `last_error`.
    pub error: Option<String>,
}

impl WebhookDelivery {
    /// True when the attempt never got an answer.
    ///
    /// The distinction the UI shows: silence is not a 500.
    pub const fn never_answered(&self) -> bool {
        self.status.is_none()
    }
}

/// Send one alert to one webhook. Never fails: the failure IS the result.
pub async fn deliver<H: WebhookHttp>(
    http: &H,
    target: &WebhookTarget,
    kind: WebhookEventType,
    body: &str,
) -> WebhookDelivery {
    let headers = signed_headers(target.secret.as_deref(), kind, body);
    match http.post(&target.url, &headers, body).await {
        Ok(reply) => {
            let ok = (200..300).contains(&reply.status);
            WebhookDelivery {
                ok,
                status: Some(reply.status),
                error: (!ok).then(|| {
                    let head: String = reply.body.chars().take(200).collect();
                    format!("{} {}", reply.status, head).trim().to_owned()
                }),
            }
        }
        // No response at all: DNS failure, refused connection, timeout.
        Err(message) => WebhookDelivery {
            ok: false,
            status: None,
            error: Some(message.chars().take(300).collect()),
        },
    }
}

/// The `failure_count` after one attempt.
///
/// A success clears the streak; a failure accumulates so a flapping endpoint is visible as a
/// number rather than as an impression. A URL edit resets it, because the streak described a
/// different destination.
pub fn failure_count_after(current: i32, delivery: &WebhookDelivery, url_changed: bool) -> i32 {
    if url_changed || delivery.ok {
        return 0;
    }
    current.saturating_add(1)
}

/// How long one delivery may take.
pub const fn delivery_timeout_ms() -> u64 {
    DELIVERY_TIMEOUT_MS
}

/// The real transport.
#[derive(Debug, Clone, Default)]
pub struct ReqwestWebhookHttp {
    client: reqwest::Client,
}

impl ReqwestWebhookHttp {
    /// Build one over a pre-configured reqwest client.
    pub const fn new(client: reqwest::Client) -> Self {
        Self { client }
    }
}

impl WebhookHttp for ReqwestWebhookHttp {
    async fn post(
        &self,
        url: &str,
        headers: &[(String, String)],
        body: &str,
    ) -> Result<DeliveryReply, String> {
        let mut builder = self.client.post(url).timeout(std::time::Duration::from_millis(DELIVERY_TIMEOUT_MS));
        for (name, value) in headers {
            builder = builder.header(name.as_str(), value.as_str());
        }
        let response = builder
            .body(body.to_owned())
            .send()
            .await
            .map_err(|err| describe(error_kind(&err)))?;
        let status = response.status().as_u16();
        // Drain the body so the connection is released rather than left half-read.
        let body = response.text().await.unwrap_or_default();
        Ok(DeliveryReply { status, body })
    }
}

/// What went wrong with a request, reduced to a sentence that cannot quote a URL.
fn error_kind(err: &reqwest::Error) -> &'static str {
    if err.is_timeout() {
        "the receiver did not answer before the deadline"
    } else if err.is_connect() {
        "could not connect to the receiver"
    } else {
        "the delivery failed"
    }
}

/// A fixed sentence, because a transport error's own text can quote a URL that carries a
/// token in its path.
fn describe(kind: &'static str) -> String {
    kind.to_owned()
}

#[cfg(test)]
mod tests {
    use super::*;

    struct Receiver {
        answer: Result<DeliveryReply, String>,
    }

    impl WebhookHttp for Receiver {
        async fn post(
            &self,
            _url: &str,
            _headers: &[(String, String)],
            _body: &str,
        ) -> Result<DeliveryReply, String> {
            self.answer.clone()
        }
    }

    fn target() -> WebhookTarget {
        WebhookTarget {
            id: "w1".into(),
            user_id: "u1".into(),
            url: "https://hooks.example.test/in".into(),
            secret: Some("s3cr3t".into()),
            events: Vec::new(),
            active: true,
        }
    }

    /// **The invariant.** A transport failure records `None`, which is "never got a response"
    /// and is deliberately distinct from a real status.
    #[tokio::test]
    async fn a_silent_receiver_records_no_status_at_all() {
        let receiver = Receiver {
            answer: Err("could not connect to the receiver".to_owned()),
        };
        let delivery = deliver(&receiver, &target(), WebhookEventType::RequestFailed, "{}").await;
        assert!(!delivery.ok);
        assert_eq!(delivery.status, None);
        assert!(delivery.never_answered());
        assert_eq!(
            delivery.error.as_deref(),
            Some("could not connect to the receiver")
        );

        // A real status is a different fact, even a bad one.
        let receiver = Receiver {
            answer: Ok(DeliveryReply { status: 500, body: "boom".into() }),
        };
        let delivery = deliver(&receiver, &target(), WebhookEventType::RequestFailed, "{}").await;
        assert_eq!(delivery.status, Some(500));
        assert!(!delivery.never_answered());
        assert_eq!(delivery.error.as_deref(), Some("500 boom".to_owned()).as_deref());
    }

    /// **The invariant.** One attempt, and nothing disables the webhook however many fail.
    #[tokio::test]
    async fn a_failure_accumulates_and_never_disables() {
        assert_eq!(delivery_timeout_ms(), 5_000);
        let failure = WebhookDelivery {
            ok: false,
            status: None,
            error: Some("x".into()),
        };
        let mut count = 0;
        for _ in 0..100 {
            count = failure_count_after(count, &failure, false);
        }
        assert_eq!(count, 100, "the count is surfaced, and there is no threshold");
        // The `active` flag is untouched by any of this: the only writer is the operator.
        assert!(target().active);

        let success = WebhookDelivery {
            ok: true,
            status: Some(204),
            error: None,
        };
        assert_eq!(failure_count_after(9, &success, false), 0);
        assert_eq!(failure_count_after(9, &failure, true), 0, "a URL edit resets the streak");
    }
}
