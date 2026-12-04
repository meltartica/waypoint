//! `accounts`: the provider credential pool.
//!
//! Accounts are **instance-wide infrastructure**, not a user's property: the
//! credentials are shared by everyone routing through the gateway, so
//! `created_by_user_id` is provenance and routing never filters on it. Two
//! consequences this module carries:
//!
//! - `token_expires_at` is an **INTEGER of Unix seconds** while
//!   `session_expires_at` is a **timestamp** (AGENTS.md §11 trap 22). Rendering
//!   them the same way put one of them fifty years out, so the conversion goes
//!   through `wp_types::UnixSeconds` / `wp_types::IsoDate` and never through a
//!   bare integer a caller could divide by 1000.
//! - `custom_headers` does **not** live on the row: it is the caller's overlay
//!   resolved per request from `provider_configs`, because a per-account value
//!   would redirect every other user's traffic.

use chrono::NaiveDateTime;
use sqlx::FromRow;

use crate::error::Result;
use crate::types::{iso_from_column, unix_seconds_from_column, JsonColumn};
use wp_types::{Account, IsoDate, ProviderName};

/// One row of `accounts`.
#[derive(Debug, Clone, FromRow)]
pub struct AccountRow {
    /// Row id.
    pub id: String,
    /// Tenant pool, or `None` for the shared pool every caller sees.
    pub tenant_id: Option<String>,
    /// Who added it. Provenance only; null after the owner is deleted.
    pub created_by_user_id: Option<String>,
    /// Provider id, as stored text. Parsed into [`ProviderName`] by
    /// [`AccountRow::into_domain`], which is where an unknown id surfaces.
    pub provider: String,

    /// API-key providers: the credential itself.
    pub api_key: Option<String>,
    /// API-key providers: a stored digest, so a row can be checked without
    /// holding the plaintext.
    pub api_key_hash: Option<String>,

    /// OAuth providers: the authorization code, before exchange.
    pub oauth_code: Option<String>,
    /// OAuth providers: access token.
    pub access_token: Option<String>,
    /// OAuth providers: refresh token.
    pub refresh_token: Option<String>,
    /// OAuth providers: **Unix seconds**, see [`unix_seconds_from_column`].
    pub token_expires_at: Option<i32>,

    /// Web-session providers: the login email.
    pub email: Option<String>,
    /// Web-session providers: the login password, AES-256-GCM ciphertext.
    pub password_encrypted: Option<String>,
    /// Web-session providers: browser cookie.
    pub session_cookie: Option<String>,
    /// Web-session providers: bearer token inside the session.
    pub session_token: Option<String>,
    /// Web-session providers: an **instant**, not a seconds count (trap 22).
    pub session_expires_at: Option<NaiveDateTime>,

    /// Upstream workspace/org id some providers want back as a header
    /// (`x-org-id`, `chatgpt-account-id`). Not derivable from the cookie: it is a
    /// sealed token, so the id has to be stored.
    pub org_id: Option<String>,

    /// Display name.
    pub nickname: Option<String>,
    /// Priority group. `1` is the highest; `0` is the default group.
    pub priority: i32,
    /// Endpoint override.
    pub endpoint: Option<String>,
    /// Synced model list. Kept on the row because capability narrowing reads it;
    /// see the note on [`AccountRow::into_domain`].
    pub models: JsonColumn<Vec<String>>,
    /// Whether the account may be routed to.
    pub active: bool,
    /// Last successful use.
    pub last_used_at: Option<NaiveDateTime>,
    /// Last model-list refresh.
    pub last_refreshed_at: Option<NaiveDateTime>,
    /// Creation time, UTC.
    pub created_at: NaiveDateTime,
    /// Last write, UTC.
    pub updated_at: NaiveDateTime,
}

impl AccountRow {
    /// Project the row onto the adapter-facing [`Account`].
    ///
    /// The projection is deliberately partial, and each omission is a decision:
    ///
    /// - `tenant_id` stays on the row: tenant scoping happens in routing, before an
    ///   adapter is ever called, and putting it on the adapter's account invites a
    ///   second, weaker scope check.
    /// - `models` stays on the row: capability narrowing reads it, and an adapter
    ///   that could see it might start second-guessing the router.
    /// - `email`, `password_encrypted`, `org_id`-adjacent web credentials are
    ///   carried through as the adapters need them; the projection is not a
    ///   redaction step.
    ///
    /// `custom_headers` is `None` by construction — see the module doc.
    pub fn into_domain(self) -> Result<Account> {
        let provider: ProviderName = self.provider.parse()?;
        Ok(Account {
            id: self.id,
            created_by_user_id: self.created_by_user_id,
            provider,
            active: self.active,
            // `0` is the default priority group, and `None` says the same thing
            // without inventing a third spelling of "unset".
            priority: if self.priority == 0 { None } else { Some(self.priority) },
            last_used_at: self.last_used_at.map(iso_from_column),
            created_at: iso_from_column(self.created_at),
            api_key: self.api_key,
            api_key_hash: self.api_key_hash,
            oauth_code: self.oauth_code,
            access_token: self.access_token,
            refresh_token: self.refresh_token,
            token_expires_at: self.token_expires_at.map(unix_seconds_from_column),
            session_cookie: self.session_cookie,
            session_token: self.session_token,
            session_expires_at: self.session_expires_at.map(|ts| IsoDate(iso_from_column(ts))),
            org_id: self.org_id,
            nickname: self.nickname,
            endpoint: self.endpoint,
            custom_headers: None,
        })
    }

    /// True when the synced list claims `model`.
    ///
    /// The router narrows the pool with this and then **falls back to the whole
    /// pool when nothing claims the id** — a fallback that belongs to the router,
    /// not here, because a model list synced before a new model shipped must not
    /// make that model unroutable.
    #[must_use]
    pub fn claims_model(&self, model: &str) -> bool {
        self.models
            .value()
            .is_some_and(|models| models.iter().any(|m| m == model))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::types::JsonColumn;

    fn account(provider: &str, token_expires_at: Option<i32>, priority: i32) -> AccountRow {
        AccountRow {
            id: "a1".into(),
            tenant_id: None,
            created_by_user_id: None,
            provider: provider.into(),
            api_key: None,
            api_key_hash: None,
            oauth_code: None,
            access_token: None,
            refresh_token: None,
            token_expires_at,
            email: None,
            password_encrypted: None,
            session_cookie: None,
            session_token: None,
            session_expires_at: None,
            org_id: None,
            nickname: None,
            priority,
            endpoint: None,
            models: JsonColumn::absent(),
            active: true,
            last_used_at: None,
            last_refreshed_at: None,
            created_at: crate::test_support::epoch(),
            updated_at: crate::test_support::epoch(),
        }
    }

    /// Trap 22: the seconds column becomes a `UnixSeconds`, so no downstream
    /// renderer can treat it as an instant and put it fifty years out.
    #[test]
    fn the_seconds_expiry_becomes_a_seconds_newtype() {
        let domain = account("codex", Some(1_800_000_000), 0).into_domain().unwrap();
        assert_eq!(domain.token_expires_at, Some(wp_types::UnixSeconds(1_800_000_000)));
        assert_eq!(
            domain.created_at,
            "1970-01-01T00:00:00.000Z",
            "an empty timestamp must still be an ISO string, not a number"
        );
        assert_eq!(domain.session_expires_at, None);
    }

    /// The default priority group is `0` on the row and `None` on the type; a
    /// non-zero priority must survive, or routing silently collapses to one group.
    #[test]
    fn priority_zero_is_unset_and_a_real_group_survives() {
        assert_eq!(account("openai", None, 0).into_domain().unwrap().priority, None);
        assert_eq!(account("openai", None, 2).into_domain().unwrap().priority, Some(2));
    }

    /// An unknown provider id must be an error, not a silently unroutable account.
    #[test]
    fn an_unknown_provider_id_is_reported() {
        assert!(account("custom", None, 0).into_domain().is_err());
    }

    /// The synced list is what capability narrowing reads, and an absent list
    /// claims nothing — the router's fallback decides what that means.
    #[test]
    fn only_a_present_list_claims_a_model() {
        let mut row = account("openai", None, 0);
        assert!(!row.claims_model("gpt-4o"));
        row.models = JsonColumn::value_of(vec!["gpt-4o".into()]);
        assert!(row.claims_model("gpt-4o"));
        assert!(!row.claims_model("gpt-4o-mini"));
    }
}
