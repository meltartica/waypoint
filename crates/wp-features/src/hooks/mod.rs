//! Outbound alerts: the five events, the signature, and the delivery that never retries.
//!
//! Ported from `services/webhooks.ts`. The events worth waking up for already existed as log
//! lines, a request row, or a count on `/healthz`:
//!
//! - an account benched because its credential is dead;
//! - a request the gateway refused on policy (rate limit, schedule, model, cap);
//! - a request that failed at every provider;
//! - a spend cap breached, softly or hard;
//! - a credential about to expire, which nothing announced at all until the first request to
//!   fail because of it.
//!
//! ## The three decisions that matter
//!
//! 1. **Delivery never touches the request path's success.** Every dispatch is
//!    fire-and-forget onto a small queue with a hard timeout, so a slow or dead endpoint
//!    cannot add latency to a chat request, and cannot fail one.
//! 2. **Storms are throttled by DEDUPE KEY, not by event type.** A cap breach is hit by
//!    every request until the period rolls over; without a floor the receiver gets thousands
//!    of identical alerts and the signal is the noise. The key is what makes two alerts "the
//!    same alert" (a key id, an account id), and the window is per key.
//! 3. **A failure is recorded, never hidden.** `last_status`/`last_error`/`failure_count`
//!    are on the row and in the UI, and **nothing auto-disables**: turning alerting off
//!    automatically is the one failure a monitoring feature must not have.
//!
//! ## Which webhooks receive an event
//!
//! An event carries the `user_id` it belongs to. A caller-level event goes to that person's
//! webhooks; an **instance-level** event (an account benched, a credential expiring) has no
//! natural owner, so it goes to every active webhook — those are infrastructure facts that
//! any operator watching the gateway wants.
//!
//! ## `events: []` means every type
//!
//! An allowlist with no entries is the failure mode of a new webhook subscribing to nothing:
//! it looks configured and silently never fires. So the empty array is the documented default
//! for "all of them", and [`WebhookTarget::subscribes_to`] is the only reader of that rule.

use serde::{Deserialize, Serialize};

pub mod dedupe;
pub mod deliver;
pub mod sign;

pub use dedupe::Dedupe;
pub use deliver::{
    delivery_timeout_ms, failure_count_after, ReqwestWebhookHttp, WebhookHttp, WebhookDelivery,
};
pub use sign::{sign_body, signing_headers, EVENT_HEADER, SIGNATURE_HEADER, USER_AGENT};

/// Every event a webhook can subscribe to.
///
/// Kept closed because the set is what the sender matches on; an unknown string in a row is
/// simply never sent, which is why a write path must reject an unknown event rather than
/// store it.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum WebhookEventType {
    /// A request was refused by gateway policy (rate limit, schedule, model, connections or
    /// a spend cap).
    RequestRefused,
    /// A request failed at every provider it was routed to.
    RequestFailed,
    /// An account was benched after a deterministic failure.
    AccountQuarantined,
    /// A spend cap was reached. Action `block` also refused the request.
    BudgetThreshold,
    /// An account credential expires within the window.
    CredentialExpiring,
}

impl WebhookEventType {
    /// The wire spelling, which is also what a row stores.
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::RequestRefused => "request.refused",
            Self::RequestFailed => "request.failed",
            Self::AccountQuarantined => "account.quarantined",
            Self::BudgetThreshold => "budget.threshold",
            Self::CredentialExpiring => "credential.expiring",
        }
    }

    /// Whether this event belongs to one person rather than to the instance.
    ///
    /// An instance-level event goes to every active webhook; a caller-level one goes to that
    /// caller's.
    pub const fn is_instance_level(self) -> bool {
        matches!(self, Self::AccountQuarantined | Self::CredentialExpiring)
    }
}

/// The five events, in the order the UI lists them.
pub const KNOWN_EVENTS: [WebhookEventType; 5] = [
    WebhookEventType::RequestRefused,
    WebhookEventType::RequestFailed,
    WebhookEventType::AccountQuarantined,
    WebhookEventType::BudgetThreshold,
    WebhookEventType::CredentialExpiring,
];

/// Parse a row's event string, or `None` for a spelling this build does not send.
pub fn parse_event(raw: &str) -> Option<WebhookEventType> {
    KNOWN_EVENTS
        .into_iter()
        .find(|kind| kind.as_str() == raw)
}

/// One alert to deliver.
#[derive(Debug, Clone, PartialEq)]
pub struct WebhookEvent {
    /// Which of the five.
    pub kind: WebhookEventType,
    /// The person this belongs to, or `None` for an instance-level fact.
    pub user_id: Option<String>,
    /// What makes two alerts of this type "the same alert".
    pub dedupe_key: String,
    /// The event's own data.
    pub payload: serde_json::Value,
}

impl WebhookEvent {
    /// The full dedupe key: type plus key, as the window is per (type, key).
    pub fn dedupe_id(&self) -> String {
        format!("{}:{}", self.kind.as_str(), self.dedupe_key)
    }
}

/// One webhook row, as the sender sees it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WebhookTarget {
    /// Row id.
    pub id: String,
    /// Owner.
    pub user_id: String,
    /// Absolute http(s) URL, validated on write.
    pub url: String,
    /// HMAC key; never returned by the API.
    pub secret: Option<String>,
    /// Subscribed event spellings. **Empty means every type.**
    pub events: Vec<String>,
    /// Whether deliveries are attempted at all.
    pub active: bool,
}

impl WebhookTarget {
    /// Whether this webhook subscribed to `kind`.
    pub fn subscribes_to(&self, kind: WebhookEventType) -> bool {
        self.events.is_empty()
            || self
                .events
                .iter()
                .any(|event| event == kind.as_str())
    }
}

/// The webhooks the event should reach.
///
/// A caller-level event is that person's business; an instance-level one is anyone's who is
/// watching. An inactive webhook is never a target.
pub fn targets_for<'a>(
    targets: &'a [WebhookTarget],
    event: &WebhookEvent,
) -> Vec<&'a WebhookTarget> {
    targets
        .iter()
        .filter(|target| target.active && target.subscribes_to(event.kind))
        .filter(|target| match &event.user_id {
            Some(user_id) => &target.user_id == user_id,
            None => true,
        })
        .collect()
}

/// The JSON body one delivery carries.
///
/// `id` is per attempt so a receiver can dedupe its own side, and `at` is the dispatch time
/// rather than the event's time: the two are the same for every event here, and one clock is
/// easier to reason about in a receiver's log.
pub fn event_body(event: &WebhookEvent, event_id: &str, now_ms: u64) -> String {
    let at = chrono::DateTime::from_timestamp_millis(i64::try_from(now_ms).unwrap_or(i64::MAX))
        .map(|instant| instant.to_rfc3339_opts(chrono::SecondsFormat::Millis, true))
        .unwrap_or_default();
    serde_json::json!({
        "id": event_id,
        "type": event.kind.as_str(),
        "at": at,
        "data": event.payload,
    })
    .to_string()
}

/// In-process delivery counters, mirroring the request-log counters.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct WebhookStats {
    /// Dispatches in flight.
    pub pending: u64,
    /// Deliveries that were answered 2xx.
    pub delivered: u64,
    /// Deliveries that were not.
    pub failed: u64,
    /// Events suppressed by the dedupe window.
    pub throttled: u64,
}

/// One dispatch, wired to its transport, its windows and its targets.
pub struct Dispatch<'a, H: WebhookHttp> {
    /// Where a POST goes.
    pub http: &'a H,
    /// The dedupe window.
    pub dedupe: &'a Dedupe,
    /// Every webhook the instance knows about.
    pub targets: &'a [WebhookTarget],
    /// The dispatch instant, in milliseconds.
    pub now_ms: u64,
}

impl<H: WebhookHttp> Dispatch<'_, H> {
    /// Send one event to every subscribed webhook, and report how many answered 2xx.
    ///
    /// A dedupe suppression returns 0 and sends nothing: that is the normal path for the
    /// second identical alert of a storm.
    pub async fn run(&self, event: &WebhookEvent, event_id: &str) -> usize {
        if !self.dedupe.allow(&event.dedupe_id(), self.now_ms) {
            return 0;
        }
        let targets = targets_for(self.targets, event);
        if targets.is_empty() {
            return 0;
        }
        let body = event_body(event, event_id, self.now_ms);
        let mut delivered = 0;
        for target in targets {
            let delivery = deliver::deliver(self.http, target, event.kind, &body).await;
            if delivery.ok {
                delivered += 1;
            }
        }
        delivered
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn target(id: &str, user: &str, events: &[&str], active: bool) -> WebhookTarget {
        WebhookTarget {
            id: id.into(),
            user_id: user.into(),
            url: format!("https://{id}.test/hook"),
            secret: Some("s3cr3t".into()),
            events: events.iter().map(|event| (*event).to_owned()).collect(),
            active,
        }
    }

    fn event(kind: WebhookEventType, user: Option<&str>) -> WebhookEvent {
        WebhookEvent {
            kind,
            user_id: user.map(str::to_owned),
            dedupe_key: "k1".into(),
            payload: serde_json::json!({"reason": "rate_limit"}),
        }
    }

    /// **The invariant.** `events: []` means every type, not none — the empty allowlist is
    /// the failure mode of a webhook that looks configured and never fires.
    #[test]
    fn an_empty_event_list_subscribes_to_everything() {
        let subscriber = target("all", "u1", &[], true);
        for kind in KNOWN_EVENTS {
            assert!(subscriber.subscribes_to(kind), "{} must fire", kind.as_str());
        }
        let narrow = target("narrow", "u1", &["budget.threshold"], true);
        assert!(narrow.subscribes_to(WebhookEventType::BudgetThreshold));
        assert!(!narrow.subscribes_to(WebhookEventType::RequestFailed));
        // An unknown spelling in a row is simply never sent.
        assert_eq!(parse_event("budget.threshold"), Some(WebhookEventType::BudgetThreshold));
        assert_eq!(parse_event("nope"), None);
    }

    /// **The invariant.** A caller-level event reaches only that person's webhooks; an
    /// instance-level one reaches every active webhook.
    #[test]
    fn a_caller_event_is_that_persons_and_an_instance_event_is_everyones() {
        let targets = vec![
            target("a", "u1", &[], true),
            target("b", "u2", &[], true),
            target("off", "u1", &[], false),
        ];
        let mine = targets_for(&targets, &event(WebhookEventType::RequestFailed, Some("u1")));
        assert_eq!(mine.len(), 1);
        assert_eq!(mine[0].id, "a");

        let theirs = targets_for(&targets, &event(WebhookEventType::AccountQuarantined, None));
        let ids: Vec<&str> = theirs.iter().map(|target| target.id.as_str()).collect();
        assert_eq!(ids, vec!["a", "b"], "an inactive webhook is never a target");
        assert!(WebhookEventType::CredentialExpiring.is_instance_level());
        assert!(!WebhookEventType::BudgetThreshold.is_instance_level());
    }

    /// The body carries the four fields a receiver matches on, and the timestamp is ISO.
    #[test]
    fn the_body_carries_the_four_fields_a_receiver_needs() {
        let body = event_body(&event(WebhookEventType::RequestRefused, Some("u1")), "e1", 0);
        let parsed: serde_json::Value = serde_json::from_str(&body).unwrap();
        assert_eq!(parsed["id"], serde_json::json!("e1"));
        assert_eq!(parsed["type"], serde_json::json!("request.refused"));
        assert_eq!(parsed["at"], serde_json::json!("1970-01-01T00:00:00.000Z"));
        assert_eq!(parsed["data"]["reason"], serde_json::json!("rate_limit"));
    }
}
