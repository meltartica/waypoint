//! The one write the sign-in flows share: an account created by a credential acquisition.
//!
//! `/accounts` has its own insert for the fields an operator types. This one exists because a
//! sign-in produces columns that route never writes — `access_token`, `refresh_token` and
//! `token_expires_at` — and the two must not diverge in the columns they *do* share (the provider
//! id is parsed, `active` starts true, `created_by_user_id` is provenance). Keeping the statement
//! here means one place to change if a column is added.
//!
//! ## Trap 22 lives in `token_expires_at`
//!
//! It is an **INTEGER of Unix seconds**, while `session_expires_at` is a timestamp. A
//! milliseconds value stored here reads as a date seventy years out, so the conversion happens
//! once, in [`unix_seconds`], and every caller passes seconds.

use serde_json::json;
use wp_db::models::account::AccountRow;
use wp_types::ProviderName;

use crate::error::ApiError;
use crate::routes::admin::accounts::account_view;
use crate::state::AppState;

const INSERT: &str = "\
INSERT INTO accounts (provider, api_key, access_token, refresh_token, token_expires_at, \
email, org_id, nickname, models, active, created_by_user_id, created_at, updated_at) \
VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, true, $10, now(), now()) RETURNING *";

/// Everything a sign-in knows when it creates an account.
#[derive(Debug)]
pub(super) struct NewAccount<'a> {
    /// The registry id, already parsed, or `None` before it was resolved.
    pub provider: Option<ProviderName>,
    /// A pasted key, for the API-key branch of the Codex import.
    pub api_key: Option<&'a str>,
    /// The OAuth access token.
    pub access_token: Option<&'a str>,
    /// The refresh token, when the provider issued one.
    pub refresh_token: Option<&'a str>,
    /// **Unix seconds**, from [`unix_seconds`].
    pub token_expires_at: Option<i32>,
    /// The signed-in email, when it could be read.
    pub email: Option<&'a str>,
    /// The workspace/account id some providers want echoed back.
    pub org_id: Option<&'a str>,
    /// The display name; never empty, because a row with no name is one nobody can identify.
    pub nickname: &'a str,
    /// Who started the sign-in. Provenance only.
    pub created_by: &'a str,
}

/// Write the account and answer the row.
///
/// The provider is required but optional on [`NewAccount`] so a caller that resolves it
/// conditionally cannot forget it: a `None` is refused before the statement rather than written as
/// a null provider, which would be an account no routing query can find.
pub(super) async fn insert(
    state: &AppState,
    new: NewAccount<'_>,
) -> Result<AccountRow, ApiError> {
    let Some(provider) = new.provider else {
        return Err(ApiError::internal("the sign-in did not resolve a provider"));
    };
    let row = sqlx::query_as::<_, AccountRow>(INSERT)
        .bind(provider.as_str())
        .bind(new.api_key)
        .bind(new.access_token)
        .bind(new.refresh_token)
        .bind(new.token_expires_at)
        .bind(new.email)
        .bind(new.org_id)
        .bind(new.nickname)
        .bind(wp_db::JsonColumn::value_of(Vec::<String>::new()))
        .bind(new.created_by)
        .fetch_one(&state.infra.pool)
        .await?;
    Ok(row)
}

/// Convert a Unix instant in seconds into the column's `INTEGER` width.
///
/// Saturating rather than wrapping: a value past `i32::MAX` is already a credential that never
/// expires, and wrapping it turns that into one that expired in 1901.
pub(super) fn unix_seconds(seconds: i64) -> i32 {
    seconds.clamp(i64::from(i32::MIN), i64::from(i32::MAX)) as i32
}

/// The answer both flows return for a newly created account.
///
/// Built from [`account_view`], so an account created here is rendered exactly like one created by
/// `/accounts` and inherits its allow-list: a new credential column cannot leak by being added to
/// the row.
pub(super) fn created_account(row: &AccountRow) -> serde_json::Value {
    let mut view = account_view(row);
    if let Some(object) = view.as_object_mut() {
        object.insert("accountId".to_owned(), json!(row.id));
    }
    view
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_seconds_value_past_the_column_width_still_reads_as_the_future() {
        assert_eq!(unix_seconds(1_700_000_000), 1_700_000_000);
        assert_eq!(unix_seconds(i64::MAX), i32::MAX);
        assert_eq!(unix_seconds(i64::MIN), i32::MIN);
    }

    #[test]
    fn the_answer_names_the_account_and_never_the_credential() {
        let row = crate::routes::admin::accounts::row_with_secret("sk-live-secret");
        let answer = created_account(&row);
        let text = answer.to_string();
        assert!(answer.get("accountId").is_some(), "{text}");
        assert!(!text.contains("sk-live-secret"), "{text}");
    }
}
