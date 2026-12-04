//! `POST /oauth/codex/renew` — spend a refresh token, store what comes back.
//!
//! ## Two providers, two meanings of "renew"
//!
//! - **Codex** runs a normal refresh grant and answers a new `expires_in`, so the stored expiry is
//!   `now + expires_in`.
//! - **Copilot** re-mints the short-lived inference token from the long-lived GitHub token, so the
//!   stored expiry is the minted token's own instant. Storing `now + expires_in` there would be a
//!   plausible number computed from the wrong clock reading.
//!
//! A provider that has neither is refused with `UNSUPPORTED` rather than being attempted: an
//! `api_key` credential does not expire, so "renew" on one has no meaning to carry out.

use std::sync::Arc;

use axum::extract::{Path, State};
use axum::Json;
use serde_json::{json, Value};
use wp_adapters::ProviderName;
use wp_db::models::account::AccountRow;

use crate::routes::admin::gate::AccountsManage;
use crate::routes::admin::respond::{invalid, not_found, ok, text, Reply};
use crate::state::AppState;

use super::accounts::unix_seconds;

const ONE: &str = "SELECT * FROM accounts WHERE id = $1";

const WRITE: &str = "\
UPDATE accounts SET access_token = $2, refresh_token = $3, token_expires_at = $4, \
last_refreshed_at = now(), updated_at = now() WHERE id = $1 RETURNING *";

/// The providers whose credential can be renewed.
fn renewable(provider: ProviderName) -> bool {
    matches!(provider, ProviderName::Codex | ProviderName::GithubCopilot)
}

/// Refresh one account's credential.
pub(crate) async fn renew(
    who: AccountsManage,
    State(state): State<Arc<AppState>>,
    Path(provider): Path<String>,
    Json(body): Json<Value>,
) -> Reply {
    let parsed = provider
        .trim()
        .parse::<ProviderName>()
        .map_err(|_| invalid("UNSUPPORTED", format!("Token renewal not supported for {provider}")))?;
    if !renewable(parsed) {
        return Err(invalid(
            "UNSUPPORTED",
            format!("Token renewal not supported for {provider}"),
        ));
    }
    let account_id =
        text(&body, "accountId").ok_or_else(|| invalid("VALIDATION_ERROR", "Send `accountId`."))?;

    let row = sqlx::query_as::<_, AccountRow>(ONE)
        .bind(&account_id)
        .fetch_optional(&state.infra.pool)
        .await?
        .ok_or_else(|| not_found("Account"))?;
    if row.provider != parsed.as_str() {
        return Err(invalid(
            "PROVIDER_MISMATCH",
            "That account's provider is not the one this route renews.",
        ));
    }
    // Copilot's refresh token is optional: the GitHub token itself is re-minted, which is the path
    // that works for an app that never opted into refresh tokens. Codex has no such fallback.
    let github = (parsed == ProviderName::GithubCopilot)
        .then(|| row.access_token.clone())
        .flatten();
    if row.refresh_token.is_none() && github.is_none() {
        return Err(invalid(
            "NO_REFRESH_TOKEN",
            "This account does not have a refresh token.",
        ));
    }

    let tokens = state
        .providers
        .oauth
        .refresh(parsed, row.refresh_token.as_deref(), github.as_deref())
        .await
        .map_err(|err| super::upstream_error(err, "the credential was not renewed"))?;

    let expires_at = match parsed {
        ProviderName::Codex if tokens.expires_in > 0 => Some(unix_seconds(
            state.now_ms().div_euclid(1000) + tokens.expires_in as i64,
        )),
        ProviderName::Codex => None,
        _ => tokens.copilot_token_expires_at.map(unix_seconds),
    };
    // `COALESCE` in spirit: a provider that answers no refresh token must not erase the one that
    // still works.
    let refresh_token = tokens
        .refresh_token
        .clone()
        .or_else(|| row.refresh_token.clone());
    let updated = sqlx::query_as::<_, AccountRow>(WRITE)
        .bind(&row.id)
        .bind(&tokens.access_token)
        .bind(refresh_token)
        .bind(expires_at)
        .fetch_one(&state.infra.pool)
        .await?;

    Ok(who.acted(ok(json!({
        "accountId": updated.id,
        "tokenExpiresAt": updated.token_expires_at,
        "message": "Token renewed successfully",
    }))))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_the_two_oauth_providers_are_renewable() {
        assert!(renewable(ProviderName::Codex));
        assert!(renewable(ProviderName::GithubCopilot));
        assert!(!renewable(ProviderName::Openai));
        assert!(!renewable(ProviderName::Anthropic));
    }
}
