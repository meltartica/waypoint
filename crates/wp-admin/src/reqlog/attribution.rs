//! Who made the call: the key, the address, the agent, and the alert that follows a
//! failure.
//!
//! Ported from the attribution columns and the `request.failed` notification in
//! `apps/api/src/services/request-log.ts`.
//!
//! ## Why these columns exist
//!
//! They existed in the schema from the start and **nothing ever wrote them**, so the
//! request log could not answer "which key made this call" even though `requireCaller`
//! resolves the key on every protocol surface — and the request drawer listed them as "not
//! recorded". A column with no writer is this repository's recurring bug class, which is
//! why they are set here, in the one place every path passes through.
//!
//! ## `null` means something in each of them
//!
//! A dashboard JWT has **no gateway key** behind it, so `gateway_key_id` and
//! `gateway_key_prefix` are legitimately `None`; `client_ip` and `user_agent` are `None`
//! when the caller sent no headers and reached the API without a proxy to supply an
//! address. A renderer that substituted "unknown" for all four would erase the distinction
//! between "no key" and "we lost it".
//!
//! ## The alert is deduped per provider, model and key
//!
//! A provider outage fails every request; a thousand identical alerts is not a signal. A
//! **client abort is excluded on purpose** — the caller already knows, because they left —
//! and the check has to be on the outcome rather than the status, because an abort is
//! recorded with a `failed` status.

use wp_db::models::request::{RequestStatus, StreamOutcome};

use super::RequestLogEntry;

/// The cap on a stored `User-Agent`.
///
/// Attacker-controlled input, and a usage record is not the place for a 4KB header.
pub const USER_AGENT_MAX_BYTES: usize = 500;

/// The cap on a stored error string.
///
/// Same rule: a provider stack trace is not a usage record.
pub const ERROR_MAX_BYTES: usize = 500;

/// The four attribution columns.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Attribution {
    /// The key used, when one was. A **soft reference**: no foreign key, so deleting a key
    /// does not rewrite history.
    pub gateway_key_id: Option<String>,
    /// The presented key's display prefix (`sk_abc123…`), never the key.
    pub gateway_key_prefix: Option<String>,
    /// Client address, as the proxy saw it.
    pub client_ip: Option<String>,
    /// Client `User-Agent`.
    pub user_agent: Option<String>,
}

impl Attribution {
    /// No attribution at all: a dashboard call with no key behind it.
    pub fn none() -> Self {
        Self::default()
    }

    /// The user agent, truncated for storage.
    pub fn user_agent_for_storage(&self) -> Option<&str> {
        self.user_agent
            .as_deref()
            .map(|agent| truncate(agent, USER_AGENT_MAX_BYTES))
    }
}

/// Cut `text` to at most `max` **bytes**, on a character boundary.
///
/// A byte slice at an arbitrary offset panics on a multi-byte character, and the input
/// here is whatever a client sent.
pub fn truncate(text: &str, max: usize) -> &str {
    if text.len() <= max {
        return text;
    }
    let mut end = max;
    while end > 0 && !text.is_char_boundary(end) {
        end -= 1;
    }
    &text[..end]
}

/// The dedupe key for a failure alert: one per provider, model and key per window.
pub fn failure_dedupe_key(entry: &RequestLogEntry) -> String {
    format!(
        "{}:{}:{}",
        entry.provider.as_str(),
        entry.model,
        entry.attribution.gateway_key_id.as_deref().unwrap_or("-")
    )
}

/// Whether this entry should raise a `request.failed` alert.
///
/// A success does not, and a client abort does not: the caller left, so telling them their
/// request failed is telling them what they already did. The abort is recorded with a
/// `failed` status, so the outcome is what decides.
pub fn should_notify_failure(entry: &RequestLogEntry) -> bool {
    if entry.status == RequestStatus::Success {
        return false;
    }
    entry.outcome != Some(StreamOutcome::ClientAbort)
}

/// The account whose `lastUsedAt` should be touched, when the row itself is suppressed.
///
/// A `noLog` key writes no usage row, but "when was this account last used" is **account
/// health** rather than usage history, and the accounts page displays it. Returning the id
/// here is how the suppression does not take a fact about the account with it.
pub fn account_to_touch(entry: &RequestLogEntry) -> Option<&str> {
    if entry.no_log {
        entry.account_id.as_deref()
    } else {
        None
    }
}

#[cfg(test)]
mod tests;
