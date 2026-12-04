//! Accounts, credentials and per-user provider configuration.
//!
//! Two type-level departures from the TS original, both closing a documented
//! trap rather than restating it in a comment:
//!
//! - [`UnixSeconds`] vs [`IsoDate`]. In TS both expiry columns were loosely typed
//!   and rendering them the same way put one of them 50 years out (AGENTS.md
//!   trap 22). Here they are distinct newtypes, so that mistake does not compile.
//! - `custom_headers` is documented as the **caller's** overlay, never stored on
//!   the account: accounts are instance-wide infrastructure, so a per-user
//!   override resolved per request is the only correct place for it.

use crate::provider::ProviderName;
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;

/// An expiry expressed in **Unix seconds**.
///
/// Not milliseconds. `Account.token_expires_at` and `Account.session_expires_at`
/// disagreed about this in TS, and one rendered 50 years out.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(transparent)]
pub struct UnixSeconds(pub i64);

impl UnixSeconds {
    /// True when this instant is in the past relative to `now`.
    pub fn is_past(self, now: UnixSeconds) -> bool {
        self.0 <= now.0
    }

    /// Seconds remaining, saturating at zero. Negative means already expired.
    pub fn remaining_secs(self, now: UnixSeconds) -> i64 {
        self.0.saturating_sub(now.0)
    }
}

/// An expiry expressed as an **ISO-8601 date string**.
///
/// Kept as the raw string rather than a parsed datetime so a provider that sends
/// an unexpected offset does not become a deserialization failure on an account
/// row that is otherwise usable. Parsing is the consumer's decision.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(transparent)]
pub struct IsoDate(pub String);

/// Credential slack for a provider account.
///
/// Every field is optional because which ones are populated depends on the
/// credential kind: api key, OAuth, or web session.
///
/// Deliberately **not** `Default`: an account with no provider is not a valid
/// value, and a derived default would hand one to every `..Default::default()`
/// literal in the service layer.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Account {
    /// Row id.
    pub id: String,
    /// Who added it. **Provenance only**: accounts are instance-wide, so routing
    /// never filters on this and it is `None` after the owner is deleted.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub created_by_user_id: Option<String>,
    /// Which provider.
    pub provider: ProviderName,
    /// Whether it may be routed to.
    pub active: bool,
    /// Priority group for `priority` routing. `None`/`0` is the default group.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub priority: Option<i32>,
    /// Last successful use, ISO.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_used_at: Option<String>,
    /// Creation time, ISO.
    pub created_at: String,

    /// API-key providers.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub api_key: Option<String>,
    /// API-key providers: stored digest.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub api_key_hash: Option<String>,

    /// OAuth providers.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub oauth_code: Option<String>,
    /// OAuth providers.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub access_token: Option<String>,
    /// OAuth providers.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub refresh_token: Option<String>,
    /// OAuth providers: **Unix seconds**, see [`UnixSeconds`].
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub token_expires_at: Option<UnixSeconds>,

    /// Web-session providers: browser cookie.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub session_cookie: Option<String>,
    /// Web-session providers: bearer within the session.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub session_token: Option<String>,
    /// Web-session providers: **ISO string**, see [`IsoDate`].
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub session_expires_at: Option<IsoDate>,

    /// The upstream workspace id, when a provider wants it back as a header
    /// (`x-org-id` for OpenCode, `chatgpt-account-id` for Codex).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub org_id: Option<String>,

    /// Display name.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub nickname: Option<String>,
    /// Endpoint override.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub endpoint: Option<String>,
    /// Extra headers for every upstream call.
    ///
    /// Applied by the **caller's** [`ProviderConfig`] overlay at request time,
    /// never stored per account: accounts are shared, so a per-user value here
    /// would redirect every other user's traffic.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub custom_headers: Option<BTreeMap<String, String>>,
}

/// A provider account being created. Separate from [`Account`] because the
/// server mints `id` and `createdAt`, and accepting them from a client is how a
/// caller overwrites another row.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CreateAccountInput {
    /// Which provider.
    pub provider: ProviderName,
    /// Display name.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub nickname: Option<String>,
    /// Priority group.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub priority: Option<i32>,
    /// API key, for api-key providers.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub api_key: Option<String>,
    /// OAuth code, for the authorization-code exchange.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub oauth_code: Option<String>,
    /// Login email, for web-session providers.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub email: Option<String>,
    /// Login password, for web-session providers.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub password: Option<String>,
    /// Endpoint override.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub endpoint: Option<String>,
}

/// One user's overrides for one provider.
///
/// Scoped per user because it is a preference, and applied as an overlay on top
/// of the shared account so it cannot change what anyone else's request does.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProviderConfig {
    /// Row id.
    pub id: String,
    /// Owner.
    pub user_id: String,
    /// Which provider.
    pub provider: ProviderName,
    /// Endpoint override.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub endpoint: Option<String>,
    /// Headers added to every upstream call.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub custom_headers: Option<BTreeMap<String, String>>,
    /// Whether this overlay is in force.
    pub active: bool,
    /// Creation time, ISO.
    pub created_at: String,
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Trap 22, made unrepresentable: a seconds value cannot be read as an ISO
    /// date, and vice versa.
    #[test]
    fn expiries_carry_their_unit_in_the_type() {
        let later = UnixSeconds(1_800_000_060);
        assert_eq!(later.remaining_secs(UnixSeconds(1_800_000_000)), 60);
        assert_eq!(UnixSeconds(1_800_000_000).remaining_secs(later), -60);
        assert!(UnixSeconds(1).is_past(UnixSeconds(2)));
        let iso = IsoDate("2026-01-01T00:00:00Z".into());
        assert_eq!(iso.0.len(), 20);
    }

    #[test]
    fn account_serde_uses_the_ts_wire_names() {
        let json = r#"{
            "id":"a1","provider":"codex","active":true,"createdAt":"2026-01-01",
            "tokenExpiresAt":1800000000,"sessionExpiresAt":"2026-01-01T00:00:00Z"
        }"#;
        let a: Account = serde_json::from_str(json).unwrap();
        assert_eq!(a.token_expires_at, Some(UnixSeconds(1_800_000_000)));
        assert!(a.session_expires_at.is_some());
        assert_eq!(a.custom_headers, None);
    }
}
