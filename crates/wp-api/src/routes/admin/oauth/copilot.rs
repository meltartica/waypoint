//! The Copilot device flow: start it, then poll it.
//!
//! `AGENTS.md` §11 trap 29 shapes both routes: GitHub answers the poll with **HTTP 200 and an
//! `error` field**, so `authorization_pending` and `slow_down` are healthy in-progress states and
//! only an unusable grant is a failure. That interpretation is `wp_adapters::oauth::PollResult`,
//! not this file — a second copy of it here is how the two drift.
//!
//! ## The GitHub token is not the inference credential
//!
//! `api.githubcopilot.com` needs a short-lived Copilot token minted *from* the GitHub token, so
//! what is stored on the account is the GitHub one (`access_token`) and the minted one is cached
//! per request by `wp_adapters::oauth::TokenStore`. Storing the GitHub token is also what makes a
//! renewal possible without another browser round trip.
//!
//! ## Pending is a 200
//!
//! The dashboard polls this route every couple of seconds while the operator types a code into
//! GitHub. A 4xx for the normal state would make the client retry policy fight the flow, so
//! `{status: "pending"}` is a success answer with nothing in it.

use std::sync::Arc;

use axum::extract::State;
use axum::Json;
use serde_json::{json, Value};
use wp_adapters::oauth::PollResult;
use wp_adapters::ProviderName;

use crate::error::ApiError;
use crate::routes::admin::gate::AccountsManage;
use crate::routes::admin::respond::{invalid, ok, text, Reply};
use crate::state::AppState;

use super::accounts::{created_account, insert, unix_seconds, NewAccount};

/// The scopes the Copilot client asks for. `read:user` is what makes the email readable.
const SCOPES: [&str; 2] = ["read:user", "user:email"];

/// `POST /oauth/github_copilot/device`
///
/// The device code is returned to the caller, not kept here: it is a value the browser's own
/// polling carries back, and a server-side copy would be a second place it can go stale.
pub(crate) async fn device(who: AccountsManage, State(state): State<Arc<AppState>>) -> Reply {
    let scopes: Vec<String> = SCOPES.iter().map(|scope| (*scope).to_owned()).collect();
    match state
        .providers
        .oauth
        .start_device_flow(ProviderName::GithubCopilot, &scopes)
        .await
    {
        Ok(grant) => Ok(who.acted(ok(serde_json::to_value(grant).unwrap_or(Value::Null)))),
        Err(err) => Err(super::upstream_error(err, "the device code could not be requested")),
    }
}

/// `POST /oauth/github_copilot/poll` — one poll, and on success one account.
pub(crate) async fn poll(
    who: AccountsManage,
    State(state): State<Arc<AppState>>,
    Json(body): Json<Value>,
) -> Reply {
    let device_code = text(&body, "deviceCode")
        .filter(|code| !code.is_empty())
        .ok_or_else(|| invalid("VALIDATION_ERROR", "Send `deviceCode`."))?;

    let tokens = match state.providers.oauth.poll_device_flow(&device_code).await {
        Ok(PollResult::Pending { .. }) => return Ok(ok(json!({ "status": "pending" }))),
        Ok(PollResult::Complete(tokens)) => tokens,
        // A grant that cannot continue is the provider's answer, not a malformed request: the
        // operator's device code expired or was denied, and the sentence says which.
        Ok(PollResult::Failed(message)) => {
            return Err(ApiError::new(502, "POLL_FAILED", message));
        }
        Err(err) => return Err(super::upstream_error(err, "the poll could not be read")),
    };

    // The expiry that matters for a Copilot account is the minted token's, because that is what
    // has to be renewed; the GitHub token itself does not expire.
    let expires_at = tokens
        .copilot_token_expires_at
        .map(unix_seconds)
        .or_else(|| expiry_from_lifetime(&tokens, state.now_ms()));
    let row = insert(
        &state,
        NewAccount {
            provider: Some(ProviderName::GithubCopilot),
            api_key: None,
            access_token: Some(&tokens.access_token),
            refresh_token: tokens.refresh_token.as_deref(),
            token_expires_at: expires_at,
            email: tokens.email.as_deref(),
            org_id: None,
            nickname: tokens.email.as_deref().unwrap_or("GitHub Copilot"),
            created_by: who.user_id(),
        },
    )
    .await?;

    let mut answer = created_account(&row);
    if let Some(object) = answer.as_object_mut() {
        object.insert("status".to_owned(), json!("complete"));
        object.insert("email".to_owned(), json!(row.email));
    }
    Ok(who.acted(ok(answer)))
}

/// `now + expires_in`, in seconds, when the provider reported a lifetime instead of an instant.
fn expiry_from_lifetime(tokens: &wp_adapters::oauth::OAuthTokens, now_ms: i64) -> Option<i32> {
    if tokens.expires_in == 0 {
        return None;
    }
    let now_secs = now_ms.div_euclid(1000);
    Some(unix_seconds(now_secs + tokens.expires_in as i64))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_lifetime_is_turned_into_an_instant_and_zero_means_unknown() {
        let tokens = wp_adapters::oauth::OAuthTokens {
            expires_in: 3600,
            ..wp_adapters::oauth::OAuthTokens::default()
        };
        assert_eq!(expiry_from_lifetime(&tokens, 1_700_000_000_000), Some(1_700_003_600));
        let indefinite = wp_adapters::oauth::OAuthTokens::default();
        assert_eq!(expiry_from_lifetime(&indefinite, 1_700_000_000_000), None);
    }
}
