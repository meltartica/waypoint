//! `POST /oauth/codex/import` — take a credential out of a pasted `~/.codex/auth.json`.
//!
//! ## Why a paste at all
//!
//! The Codex CLI's own sign-in writes that file, and it already contains everything an account
//! needs — an `id_token` with the ChatGPT account id, an access token and a refresh token. Importing
//! it is the only path that works where the browser flow cannot run: a headless host, a machine
//! whose port 1455 is already taken, or a person who signed in with the CLI before installing the
//! gateway.
//!
//! ## Two shapes, one route
//!
//! - **A token pair** (`tokens.id_token` + `tokens.access_token`) becomes a `chatgpt` account. The
//!   account id comes from the id_token because the inference endpoint needs it back as
//!   `chatgpt-account-id`, and that token is the only place it appears.
//! - **An API key** (`OPENAI_API_KEY`) becomes an `api_key` account, stored as the key with no
//!   tokens. A file usually has one or the other.
//!
//! `auth_mode` is accepted absent — the CLI stopped writing it — and refused only when it names a
//! mode other than `chatgpt`, because that file would not carry a ChatGPT token pair at all.

use std::sync::Arc;

use axum::extract::State;
use axum::Json;
use serde_json::{json, Value};
use wp_oauth::claims_from_id_token;
use wp_types::ProviderName;

use crate::routes::admin::gate::AccountsManage;
use crate::routes::admin::respond::{invalid, ok, Reply};
use crate::state::AppState;

use super::accounts::{created_account, insert, NewAccount};

/// The message the operator sees when the paste is not JSON at all.
const NOT_JSON: &str = "That does not look like JSON. Paste the whole contents of ~/.codex/auth.json.";

/// The message for a JSON document with neither a token pair nor a key.
const NOT_AUTH: &str = "Expected the contents of ~/.codex/auth.json: an object with a `tokens` block \
                        (id_token, access_token) or an OPENAI_API_KEY.";

/// Import a credential from a pasted file.
pub(crate) async fn import(
    who: AccountsManage,
    State(state): State<Arc<AppState>>,
    Json(body): Json<Value>,
) -> Reply {
    let candidate = candidate(&body)?;
    check_shape(&candidate)?;
    let nickname = nickname_of(&body);
    match candidate.get("tokens").filter(|tokens| tokens.is_object()) {
        // An API-key login has no token pair, so the key is the credential.
        None => api_key_account(&state, &who, api_key_of(&candidate), nickname).await,
        Some(tokens) => token_account(&state, &who, tokens, nickname).await,
    }
}

/// Everything the document must be before a row is written.
fn check_shape(candidate: &Value) -> Result<(), crate::error::ApiError> {
    if !looks_like_auth_file(candidate) {
        return Err(invalid("INVALID_AUTH_FILE", NOT_AUTH));
    }
    if let Some(mode) = candidate.get("auth_mode").and_then(Value::as_str) {
        if mode != "chatgpt" {
            return Err(invalid(
                "WRONG_AUTH_MODE",
                format!("This file was written for auth_mode \"{mode}\". Sign in with ChatGPT and re-export it."),
            ));
        }
    }
    Ok(())
}

/// The nickname the operator typed, bounded — it is a display name in a table.
fn nickname_of(body: &Value) -> Option<&str> {
    body.get("nickname")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|name| !name.is_empty() && name.chars().count() <= 120)
}

/// The `OPENAI_API_KEY` a document carries, if any.
fn api_key_of(candidate: &Value) -> Option<&str> {
    candidate
        .get("OPENAI_API_KEY")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|key| !key.is_empty())
}

/// A file with no `tokens` block is either an API key or not an auth file at all.
async fn api_key_account(
    state: &Arc<AppState>,
    who: &AccountsManage,
    key: Option<&str>,
    nickname: Option<&str>,
) -> Reply {
    let Some(key) = key else {
        return Err(invalid("NO_TOKENS", NOT_AUTH));
    };
    let row = insert(
        state,
        NewAccount {
            provider: Some(ProviderName::Codex),
            api_key: Some(key),
            access_token: None,
            refresh_token: None,
            token_expires_at: None,
            email: None,
            org_id: None,
            nickname: nickname.unwrap_or("OpenAI Codex (API key)"),
            created_by: who.user_id(),
        },
    )
    .await?;
    let mut answer = created_account(&row);
    if let Some(object) = answer.as_object_mut() {
        object.insert("mode".to_owned(), json!("api_key"));
        object.insert("message".to_owned(), json!("Imported an OpenAI API key."));
    }
    Ok(who.acted(ok(answer)))
}

/// The `chatgpt` shape: an id_token for the account id, an access token to infer with.
async fn token_account(
    state: &Arc<AppState>,
    who: &AccountsManage,
    tokens: &Value,
    nickname: Option<&str>,
) -> Reply {
    let id_token = tokens.get("id_token").and_then(Value::as_str).unwrap_or("");
    let access_token = tokens.get("access_token").and_then(Value::as_str).unwrap_or("");
    if access_token.is_empty() {
        return Err(invalid("INVALID_AUTH_FILE", NOT_AUTH));
    }
    let claims = claims_from_id_token(id_token);
    // `tokens.account_id` wins when present: the CLI writes it for accounts already bound to an
    // organisation, and the id_token's claim can lag a plan change.
    let org_id = tokens
        .get("account_id")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|id| !id.is_empty())
        .map(str::to_owned)
        .or_else(|| claims.account_id.clone());
    let nickname = nickname
        .map(str::to_owned)
        .or_else(|| claims.email.clone())
        .unwrap_or_else(|| "OpenAI Codex".to_owned());
    let refresh_token = tokens
        .get("refresh_token")
        .and_then(Value::as_str)
        .filter(|token| !token.is_empty());

    let row = insert(
        state,
        NewAccount {
            provider: Some(ProviderName::Codex),
            api_key: None,
            access_token: Some(access_token),
            refresh_token,
            // An imported file carries no expiry: the CLI refreshes on use. A guessed deadline
            // would make a working account look expired.
            token_expires_at: None,
            email: claims.email.as_deref(),
            org_id: org_id.as_deref(),
            nickname: &nickname,
            created_by: who.user_id(),
        },
    )
    .await?;

    let message = match &row.email {
        Some(email) => format!("Imported the Codex session for {email}."),
        None => "Imported the Codex session.".to_owned(),
    };
    let mut answer = created_account(&row);
    if let Some(object) = answer.as_object_mut() {
        object.insert("mode".to_owned(), json!("chatgpt"));
        object.insert("email".to_owned(), json!(row.email));
        object.insert("message".to_owned(), json!(message));
    }
    Ok(who.acted(ok(answer)))
}

/// The JSON document to inspect: `json` wins, then `content` parsed.
fn candidate(body: &Value) -> Result<Value, crate::error::ApiError> {
    if let Some(document) = body.get("json") {
        if !document.is_null() {
            return Ok(document.clone());
        }
    }
    let Some(content) = body
        .get("content")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|text| !text.is_empty())
    else {
        return Err(invalid("VALIDATION_ERROR", "Send `content` or `json`."));
    };
    serde_json::from_str(content).map_err(|_| invalid("INVALID_JSON", NOT_JSON))
}

/// Whether the document claims to be an auth file at all.
///
/// Deliberately loose in the same two places the TypeScript's schema was: `tokens` may be absent
/// when a key is present, and every string may be absent. Tightening it here would refuse files the
/// CLI is still writing.
fn looks_like_auth_file(document: &Value) -> bool {
    if !document.is_object() {
        return false;
    }
    let has_tokens = document.get("tokens").is_some_and(|tokens| tokens.is_object());
    let has_key = document
        .get("OPENAI_API_KEY")
        .and_then(Value::as_str)
        .is_some_and(|key| !key.trim().is_empty());
    has_tokens || has_key
}

#[cfg(test)]
mod tests {
    use super::*;

    fn parse(text: &str) -> Value {
        serde_json::from_str(text).expect("valid json")
    }

    #[test]
    fn a_file_with_tokens_is_recognised_and_a_stray_object_is_not() {
        assert!(looks_like_auth_file(&parse(
            r#"{"tokens":{"id_token":"a","access_token":"b"}}"#
        )));
        assert!(looks_like_auth_file(&parse(r#"{"OPENAI_API_KEY":"sk-1"}"#)));
        assert!(!looks_like_auth_file(&parse(r#"{"models":[]}"#)));
        assert!(!looks_like_auth_file(&parse("[]")));
    }

    #[test]
    fn the_candidate_is_the_object_body_or_the_parsed_text() {
        let object = candidate(&json!({ "json": { "OPENAI_API_KEY": "sk-1" } })).expect("a document");
        assert_eq!(object["OPENAI_API_KEY"], json!("sk-1"));

        let text = candidate(&json!({ "content": " {\"OPENAI_API_KEY\":\"sk-2\"} " })).expect("a document");
        assert_eq!(text["OPENAI_API_KEY"], json!("sk-2"));
    }
}
