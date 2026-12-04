//! The Codex browser sign-in: start it, poll it, and report whether the listener is up.
//!
//! ## Why these three routes are separate from the listener that receives the redirect
//!
//! `AGENTS.md` §11 trap 28: `auth.openai.com` accepts any `redirect_uri` and then only completes
//! at the registered `http://localhost:1455/auth/callback`. So the browser goes to a port this api
//! process does not own. The `wp-oauth` binary owns it, and the two halves meet in the
//! `codex_sign_ins` row: **start** writes a verifier and a state, the listener claims the row with
//! the code, and **poll** reads the row back.
//!
//! The row is why this works at all. The TypeScript kept the same state in a module-level `Map`
//! inside its `oauth` service, which meant only that process could finish a sign-in and a restart
//! lost it; a row means either process can, and the poll does not need to land on one replica.
//!
//! ## The code is exchanged here, not in the listener
//!
//! The listener has one job — capture `code` against `state` and answer the browser — and no
//! database privileges beyond claiming its own row. The exchange needs the account write, the
//! claim parsing and the audit trail, all of which belong to this process.

use std::sync::Arc;
use std::time::Duration;

use axum::extract::State;
use serde_json::{json, Value};
use wp_adapters::oauth::new_verifier;
use wp_oauth::pending::{SignIn, SignInStatus};
use wp_oauth::{claims_from_id_token, redirect_uri, PgSignInStore, SignInStore};
use wp_types::ProviderName;

use crate::error::ApiError;
use crate::routes::admin::gate::{AccountsManage, AccountsView};
use crate::routes::admin::respond::{ok, raw, Reply};
use crate::state::AppState;

use super::accounts::{created_account, insert, unix_seconds, NewAccount};

/// How long a TCP probe of the listener may take before it is reported as down.
const PROBE_TIMEOUT: Duration = Duration::from_millis(400);

/// Where the listener lives, as seen from this process.
///
/// The redirect URI always says `localhost`, because that is what the browser must use; the probe
/// has to reach it from here, which is `127.0.0.1` in a single-host deployment and the service
/// name in compose. Hence one variable for the probe and none for the URI.
const HOST_ENV: &str = "CODEX_OAUTH_HOST";

/// `POST /oauth/codex/start-callback-server`
///
/// Answers the URL to open. Nothing is exchanged and no account exists yet.
pub(crate) async fn start(who: AccountsManage, State(state): State<Arc<AppState>>) -> Reply {
    let now = state.now_ms();
    let verifier = new_verifier();
    let challenge = wp_adapters::oauth::code_challenge(&verifier);
    // The state is the grant: 32 random bytes, base64url, and the only value the redirect carries
    // back. Reusing a verifier across attempts would let a captured code complete a second sign-in.
    let nonce = new_verifier();
    let redirect = redirect_uri(listener_port());
    let url = state
        .providers
        .oauth
        .authorization_url(&redirect, &challenge, &nonce)
        .map_err(|err| super::upstream_error(err, "the authorization URL could not be built"))?;

    let sign_in = SignIn::new(
        nonce.clone(),
        who.user_id().to_owned(),
        verifier,
        redirect.clone(),
        now,
    );
    let store = PgSignInStore::new(state.infra.pool.clone());
    let written = store.put(&sign_in).await;
    if let Err(why) = written {
        // A redirect carrying an unwritten state looks like a success that failed one step
        // later, so this refuses instead of handing out a URL.
        return Err(ApiError::unavailable("SIGN_IN_UNSTORED", why));
    }
    Ok(who.acted(ok(json!({
        "authUrl": url,
        "redirectUri": redirect,
        "state": nonce,
        "expiresInMs": wp_oauth::SIGN_IN_TTL_MS,
        "listener": status_of().await,
    }))))
}

/// `POST /oauth/codex/poll-callback` — the newest sign-in's outcome, once.
pub(crate) async fn poll(who: AccountsManage, State(state): State<Arc<AppState>>) -> Reply {
    let now = state.now_ms();
    let store = PgSignInStore::new(state.infra.pool.clone());
    let Some(sign_in) = store.latest_for(who.user_id(), now).await else {
        return Ok(raw(pending()));
    };

    match sign_in.status_at(now) {
        SignInStatus::Pending => Ok(raw(pending())),
        // A row past its lifetime is dropped here rather than swept: leaving it would make every
        // later start answer on the dead row instead of the new attempt's.
        SignInStatus::Expired => {
            store.clear(&sign_in.state).await;
            Ok(raw(pending()))
        }
        SignInStatus::Failed => {
            let message = sign_in
                .error
                .clone()
                .unwrap_or_else(|| "the provider refused the sign-in".to_owned());
            store.clear(&sign_in.state).await;
            Ok(raw(json!({ "success": false, "status": "error", "error": message })))
        }
        SignInStatus::Complete => complete(&state, &store, &sign_in, who).await,
    }
}

/// `GET /oauth/codex/callback-status`
///
/// Reports the listener's reachability by connecting to it, not by asking a flag: the listener is
/// another process, so a flag here would be a second source of truth that cannot see it.
pub(crate) async fn status(_: AccountsView) -> Reply {
    Ok(ok(status_of().await))
}

/// Exchange the captured code and create the account.
async fn complete(
    state: &AppState,
    store: &PgSignInStore,
    sign_in: &SignIn,
    who: AccountsManage,
) -> Reply {
    let Some(code) = sign_in.code.clone() else {
        // Complete with no code is a row someone wrote by hand; treat it as nothing happened.
        store.clear(&sign_in.state).await;
        return Ok(raw(pending()));
    };
    let tokens = match state
        .providers
        .oauth
        .exchange_code(&code, &sign_in.redirect_uri, &sign_in.verifier)
        .await
    {
        Ok(tokens) => tokens,
        Err(err) => {
            // The code is spent upstream whether or not the exchange succeeded, so the row must
            // not survive to be retried: a second exchange would fail on a used code and read as
            // an expired session.
            store.clear(&sign_in.state).await;
            return Err(super::upstream_error(err, "the authorization code was not accepted"));
        }
    };

    let claims = tokens
        .id_token
        .as_deref()
        .map(claims_from_id_token)
        .unwrap_or_default();
    let expires_at = if tokens.expires_in == 0 {
        None
    } else {
        Some(unix_seconds(
            state.now_ms().div_euclid(1000) + tokens.expires_in as i64,
        ))
    };
    let nickname = claims.email.clone().unwrap_or_else(|| "OpenAI Codex".to_owned());
    let row = insert(
        state,
        NewAccount {
            provider: Some(ProviderName::Codex),
            api_key: None,
            access_token: Some(&tokens.access_token),
            refresh_token: tokens.refresh_token.as_deref(),
            token_expires_at: expires_at,
            email: claims.email.as_deref().or(tokens.email.as_deref()),
            org_id: claims.account_id.as_deref(),
            nickname: &nickname,
            created_by: who.user_id(),
        },
    )
    .await?;
    store.clear(&sign_in.state).await;

    let account = created_account(&row);
    // Flat, because the dialog branches on **this** `success` (`poll.success`) and reads the
    // account from `poll.data`. Enveloped, the envelope's own `true` answered first and the
    // dialog said "Connected. The account is ready." on its first poll, before the user had
    // even finished the consent page.
    Ok(who.acted(raw(json!({
        "success": true,
        "status": "complete",
        "mode": "chatgpt",
        "email": row.email,
        "data": account,
    }))))
}

/// The answer for "nothing has happened yet".
fn pending() -> Value {
    json!({ "success": false, "status": "pending", "pending": true })
}

/// The listener's port, as configured for it.
fn listener_port() -> u16 {
    std::env::var(wp_oauth::PORT_ENV)
        .ok()
        .and_then(|raw| raw.trim().parse::<u16>().ok())
        .unwrap_or(wp_oauth::DEFAULT_PORT)
}

/// Where to reach the listener from this process.
fn listener_host() -> String {
    std::env::var(HOST_ENV)
        .ok()
        .map(|raw| raw.trim().to_owned())
        .filter(|value| !value.is_empty())
        .unwrap_or_else(|| "127.0.0.1".to_owned())
}

/// The status payload, shared by `start` and `status`.
async fn status_of() -> Value {
    let port = listener_port();
    let host = listener_host();
    let reachable = matches!(
        tokio::time::timeout(
            PROBE_TIMEOUT,
            tokio::net::TcpStream::connect(format!("{host}:{port}")),
        )
        .await,
        Ok(Ok(_))
    );
    json!({
        "listening": reachable,
        "port": port,
        "redirectUri": redirect_uri(port),
        "probe": format!("{host}:{port}"),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_pending_answer_is_a_success_with_a_status_and_not_an_error() {
        let answer = pending();
        assert_eq!(answer.get("status").and_then(Value::as_str), Some("pending"));
        assert_eq!(answer.get("pending").and_then(Value::as_bool), Some(true));
    }

    #[test]
    fn the_probe_target_is_configurable_because_the_listener_is_another_process() {
        // The redirect URI must always say localhost: it is the browser's address, not ours.
        assert!(redirect_uri(listener_port()).starts_with("http://localhost:"));
        assert!(!listener_host().is_empty());
    }
}
