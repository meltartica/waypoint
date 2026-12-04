//! The one shape an account row reaches the wire in, and the provider lookup beside it.
//!
//! This is the file `AGENTS.md` §9's "never a credential value" rule is enforced in. The
//! projection is an **allow-list**: every field is named, so a column added to `AccountRow`
//! later is invisible here until someone decides it should be visible. A field-by-field
//! strip of a serialised row would fail the other way — the new column would ship.

use serde_json::{json, Value};
use wp_db::models::account::AccountRow;
use wp_types::ProviderName;

use crate::error::ApiError;
use crate::routes::admin::respond::{self, invalid, iso_opt, prefix_of};

/// How many characters of a stored credential the list shows.
const PREFIX_CHARS: usize = 8;

/// One row, shaped for the dashboard. **An allow-list**, so a new column cannot leak.
pub(crate) fn account_view(row: &AccountRow) -> Value {
    json!({
        "id": row.id,
        "provider": row.provider,
        "tenantId": row.tenant_id,
        "nickname": row.nickname,
        "email": row.email,
        "orgId": row.org_id,
        "priority": row.priority,
        "endpoint": row.endpoint,
        "active": row.active,
        "models": row.models.value().cloned().unwrap_or_default(),
        // Credentials: a prefix and two booleans, never a value.
        "keyPrefix": row.api_key.as_deref().map(|key| prefix_of(key, PREFIX_CHARS)),
        "hasKey": row.api_key.is_some(),
        "hasSession": row.session_cookie.is_some(),
        "hasOauth": row.access_token.is_some() || row.refresh_token.is_some(),
        // Unix **seconds**, exactly as stored.
        "tokenExpiresAt": row.token_expires_at,
        // A timestamp column, so an ISO instant.
        "sessionExpiresAt": iso_opt(row.session_expires_at),
        "lastUsedAt": iso_opt(row.last_used_at),
        "createdAt": respond::iso(row.created_at),
        "updatedAt": respond::iso(row.updated_at),
    })
}

/// The provider, resolved against the registry so a typo cannot create an account nothing
/// can route to.
pub(crate) fn provider_of(raw: &str) -> Result<ProviderName, ApiError> {
    ProviderName::ALL
        .iter()
        .copied()
        .find(|provider| provider.as_str() == raw || provider.as_slug() == raw)
        .ok_or_else(|| {
            invalid(
                "VALIDATION_ERROR",
                format!("\"{raw}\" is not a provider this gateway registers."),
            )
        })
}

/// The `models` array from a body, as the strings the column stores.
///
/// A list of strings, or nothing: an entry that is not a string is dropped rather than
/// stored as `null`, because `Account.models` is what `capableAccounts` reads and a `null`
/// in it makes an account claim a model that does not exist.
pub(crate) fn models_of(body: &Value) -> Option<Vec<String>> {
    body.get("models").and_then(Value::as_array).map(|rows| {
        rows.iter()
            .filter_map(Value::as_str)
            .map(str::to_owned)
            .collect::<Vec<String>>()
    })
}

/// A row literal for the projection tests. Public to the crate so `models_admin` can build
/// one without a database.
#[cfg(test)]
pub(crate) fn row_with_secret(secret: &str) -> AccountRow {
    AccountRow {
        id: "acct-1".into(),
        tenant_id: None,
        created_by_user_id: Some("user-1".into()),
        provider: "openai".into(),
        api_key: Some(secret.into()),
        api_key_hash: None,
        oauth_code: None,
        access_token: Some("oauth-access-token-value".into()),
        refresh_token: Some("oauth-refresh-token-value".into()),
        token_expires_at: Some(1_700_003_600),
        email: None,
        password_encrypted: Some("enc-password-value".into()),
        session_cookie: Some("session-cookie-value".into()),
        session_token: None,
        session_expires_at: Some(epoch()),
        org_id: None,
        nickname: Some("work".into()),
        priority: 1,
        endpoint: None,
        models: wp_db::JsonColumn::value_of(vec!["gpt-4o".to_owned()]),
        active: true,
        last_used_at: None,
        last_refreshed_at: None,
        created_at: epoch(),
        updated_at: epoch(),
    }
}

/// The Unix epoch, as the timestamp columns hold it.
#[cfg(test)]
pub(crate) fn epoch() -> chrono::NaiveDateTime {
    chrono::DateTime::from_timestamp(0, 0)
        .expect("the Unix epoch is a valid instant")
        .naive_utc()
}

#[cfg(test)]
mod tests {
    use super::*;

    /// **Invariant 11, accounts.** No response body in this subtree contains a stored
    /// credential: an account answers a **key prefix** only. The projection is an
    /// allow-list, so this test fails the moment a secret field is added to it.
    #[test]
    fn no_credential_is_ever_projected() {
        let secret = "sk-live-abcdefghijklmnopqrstuvwxyz";
        let body = account_view(&row_with_secret(secret)).to_string();
        for forbidden in [
            secret,
            "oauth-access-token-value",
            "oauth-refresh-token-value",
            "session-cookie-value",
            "enc-password-value",
        ] {
            assert!(!body.contains(forbidden), "{forbidden} leaked into {body}");
        }
        let view = account_view(&row_with_secret(secret));
        assert_eq!(view["hasKey"], json!(true));
        assert_eq!(view["hasSession"], json!(true));
        assert_eq!(
            view["keyPrefix"],
            json!("sk-live-…"),
            "eight characters is enough to tell two keys apart and useless as a credential"
        );
    }

    /// **Trap 22.** `tokenExpiresAt` stays Unix seconds and `sessionExpiresAt` is an ISO
    /// string; one helper for both put one of them fifty years out.
    #[test]
    fn the_two_expiry_columns_are_rendered_in_their_own_units() {
        let view = account_view(&row_with_secret("sk-12345678"));
        assert_eq!(view["tokenExpiresAt"], json!(1_700_003_600_i64));
        assert_eq!(view["sessionExpiresAt"], json!("1970-01-01T00:00:00.000Z"));
    }

    /// A provider that is not registered is refused, so a typo cannot create an account no
    /// router will ever select.
    #[test]
    fn an_unregistered_provider_is_refused() {
        assert!(provider_of("openai").is_ok());
        assert!(provider_of("open-ai").is_err());
    }

    /// A model list keeps its strings and drops anything else: `capableAccounts` reads this
    /// column, and a `null` entry would look like a claim on a model that does not exist.
    #[test]
    fn a_model_list_keeps_only_strings() {
        let rows = models_of(&json!({"models": ["gpt-4o", 7, null, "claude"]}))
            .expect("a list was sent");
        assert_eq!(rows, vec!["gpt-4o".to_owned(), "claude".to_owned()]);
        assert_eq!(models_of(&json!({})), None, "absent is not empty");
        assert_eq!(models_of(&json!({"models": []})), Some(Vec::new()));
    }
}
