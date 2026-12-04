//! `webhooks`: an outbound alert destination.
//!
//! Until this existed, a failure was discoverable only by opening the dashboard, so
//! the events that most need attention — an account benched, a spend cap breached, a
//! key refusing traffic — were the ones nobody saw.
//!
//! Three deliberate absences, each visible in the columns:
//!
//! - **No retry ladder.** One attempt, outcome recorded on the row. `failure_count`
//!   is surfaced and never acted on: auto-disabling after N failures turns alerting
//!   off exactly when things are broken.
//! - **`last_status: NULL` means never got a response**, which is why it is
//!   `Option<i32>` and not `0`: a real status is a different fact from silence.
//! - **`events: []` means every type.** An allowlist with no entries is the failure
//!   mode of a new webhook subscribing to nothing, so the empty array is the
//!   documented default rather than an error.
//!
//! `secret` signs the body (`X-Waypoint-Signature: sha256=<hex>`) and is never
//! returned by the API: a secret you can read back from a list endpoint is not much
//! of a secret.

use chrono::NaiveDateTime;
use sqlx::FromRow;

/// The five events the gateway emits.
///
/// Kept closed because the set is what the sender matches on; an unknown string in
/// a row is simply never sent, which is why a write path must reject an unknown
/// event rather than store it.
pub const KNOWN_EVENTS: [&str; 5] = [
    "request.refused",
    "request.failed",
    "account.quarantined",
    "budget.threshold",
    "credential.expiring",
];

/// One row of `webhooks`.
#[derive(Debug, Clone, FromRow)]
pub struct WebhookRow {
    /// Row id.
    pub id: String,
    /// Owner. A caller-level event goes to that person's webhooks only.
    pub user_id: String,
    /// Display name.
    pub name: String,
    /// Absolute http(s) URL. Validated on write, because a typo here is silence.
    pub url: String,
    /// HMAC-SHA256 key. Never returned by the API.
    pub secret: Option<String>,
    /// Subscribed event types. **Empty means every type.**
    pub events: Vec<String>,
    /// Whether deliveries are attempted.
    pub active: bool,
    /// When the last delivery was attempted.
    pub last_delivery_at: Option<NaiveDateTime>,
    /// HTTP status of the last attempt, or `None` when it never got a response.
    pub last_status: Option<i32>,
    /// Error text of the last attempt.
    pub last_error: Option<String>,
    /// Consecutive failures. Reset by a success **and** by a URL edit.
    pub failure_count: i32,
    /// Creation time, UTC.
    pub created_at: NaiveDateTime,
    /// Last write, UTC.
    pub updated_at: NaiveDateTime,
}

impl WebhookRow {
    /// Whether this webhook subscribed to `event`.
    ///
    /// An empty list subscribes to everything. Reading it as "nothing" is the bug
    /// the empty-array default exists to prevent, and it is invisible: the webhook
    /// looks configured and silently never fires.
    #[must_use]
    pub fn subscribes_to(&self, event: &str) -> bool {
        self.events.is_empty() || self.events.iter().any(|e| e == event)
    }

    /// True when the last attempt never got an answer.
    ///
    /// Distinct from a 500: a dead endpoint and an endpoint that answered badly are
    /// different problems, and only one of them is fixed by restarting the receiver.
    #[must_use]
    pub const fn never_answered(&self) -> bool {
        self.last_delivery_at.is_some() && self.last_status.is_none()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn webhook(events: &[&str], status: Option<i32>) -> WebhookRow {
        WebhookRow {
            id: "w1".into(),
            user_id: "u1".into(),
            name: "Ops".into(),
            url: "https://example.test/hook".into(),
            secret: Some("s3cr3t".into()),
            events: events.iter().map(|e| (*e).to_owned()).collect(),
            active: true,
            last_delivery_at: Some(crate::test_support::epoch()),
            last_status: status,
            last_error: None,
            failure_count: 0,
            created_at: crate::test_support::epoch(),
            updated_at: crate::test_support::epoch(),
        }
    }

    /// An empty subscription list means every event, not no events.
    #[test]
    fn an_empty_event_list_subscribes_to_everything() {
        assert!(webhook(&[], None).subscribes_to("request.failed"));
        assert!(webhook(&["budget.threshold"], None).subscribes_to("budget.threshold"));
        assert!(!webhook(&["budget.threshold"], None).subscribes_to("request.failed"));
    }

    /// A silent endpoint is not the same as a failing one.
    #[test]
    fn a_null_last_status_means_no_response() {
        assert!(webhook(&[], None).never_answered());
        assert!(!webhook(&[], Some(500)).never_answered());
        assert!(!webhook(&[], Some(200)).never_answered());
    }

    /// Every documented event must be matchable, so a typo in the sender shows up
    /// here rather than as an alert that never arrives.
    #[test]
    fn the_event_set_is_the_documented_five() {
        assert_eq!(KNOWN_EVENTS.len(), 5);
        for event in KNOWN_EVENTS {
            assert!(webhook(&[event], None).subscribes_to(event));
        }
    }
}
