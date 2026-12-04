//! The five subcommands, and the shared envelope handling they all need.
//!
//! Every dashboard route answers the same shape, so the CLI decodes it in one
//! place: `{"success": true, "data": ...}` on success, and
//! `{"success": false, "error": {"code", "message"}}` on failure.
//!
//! The reason a 403 gets its own rendering is a support problem, not a cosmetic
//! one. `GET /providers` and `GET /accounts` are gated on `accounts.view`, and the
//! TypeScript CLI printed `err.message` from axios, which for a 403 is
//! "Request failed with status code 403". The one fact the operator needed (which
//! permission their role is missing) was in the body the whole time, and the
//! answer they were given sent them looking for a broken gateway. See
//! [`failure_message`].
//!
//! Every function here takes the [`Client`] by reference, so a test swaps the
//! transport and the store and nothing in this module knows the difference.

use anyhow::{anyhow, Result};
use serde::de::DeserializeOwned;
use serde::Deserialize;
use wp_types::Permission;

use crate::client::Client;
use crate::http::{HttpRequest, HttpResponse};

pub mod accounts;
pub mod chat;
pub mod login;
pub mod providers;
pub mod status;

/// The code the server sends when a role is missing a permission.
pub const FORBIDDEN: &str = "FORBIDDEN";

/// The sentence a 403 body carries, which names the permission.
pub const MISSING_PERMISSION: &str = "Missing permission: ";

/// The `{success, data?, error?}` envelope.
#[derive(Debug, Clone, Deserialize)]
pub struct Envelope<T> {
    /// False when the route refused.
    #[serde(default)]
    pub success: bool,
    /// The payload, on success.
    ///
    /// No `#[serde(default)]`: an `Option` field is already optional for serde, and
    /// the attribute would additionally demand `T: Default`, which an envelope
    /// holding a decoded row list has no reason to provide.
    pub data: Option<T>,
    /// The reason, on failure.
    pub error: Option<ApiError>,
}

/// The `error` branch: a stable machine code plus a sentence written for a person.
#[derive(Debug, Clone, Deserialize)]
pub struct ApiError {
    /// Stable code, e.g. `FORBIDDEN`, `LOGIN_FAILED`, `CAPTCHA_REQUIRED`.
    #[serde(default)]
    pub code: String,
    /// What went wrong, in words.
    #[serde(default)]
    pub message: String,
}

/// The line to show for a failed response.
///
/// A 403 whose envelope code is [`FORBIDDEN`] becomes `your role lacks
/// <permission>`. The permission is taken from the server's own sentence when it
/// names one, and from `required` only as a fallback: the caller's guess about
/// which gate it hit is exactly what can be wrong, and naming the wrong
/// permission sends someone to edit the wrong switch.
pub fn failure_message(status: u16, body: &str, required: Option<Permission>) -> String {
    let parsed = serde_json::from_str::<Envelope<serde_json::Value>>(body)
        .ok()
        .and_then(|envelope| envelope.error);
    if parsed.as_ref().map(|e| e.code.as_str()) == Some(FORBIDDEN) {
        if let Some(permission) = denied_permission(parsed.as_ref(), required) {
            return format!("your role lacks {permission}");
        }
    }
    match parsed {
        Some(err) if !err.message.trim().is_empty() => err.message,
        Some(err) if !err.code.is_empty() => format!("request failed: {}", err.code),
        _ => format!("request failed with HTTP {status}"),
    }
}

/// Which permission the refusal names, from the body, else from the caller.
fn denied_permission(error: Option<&ApiError>, required: Option<Permission>) -> Option<String> {
    let named = error
        .map(|e| e.message.trim())
        .and_then(|message| message.strip_prefix(MISSING_PERMISSION))
        .map(|key| key.trim().trim_end_matches('.').to_owned())
        .filter(|key| !key.is_empty());
    named.or_else(|| required.map(|p| p.as_str().to_owned()))
}

/// Decode the envelope, or turn the failure into the rendered line.
pub fn expect_ok<T: DeserializeOwned>(response: &HttpResponse, required: Option<Permission>) -> Result<T> {
    if !response.is_success() {
        return Err(anyhow!(
            "{}",
            failure_message(response.status, &response.body, required)
        ));
    }
    let envelope: Envelope<T> = serde_json::from_str(&response.body).map_err(|err| {
        anyhow!("the gateway answered something this client cannot read: {err}")
    })?;
    if !envelope.success {
        // A `success: false` with HTTP 200 counts as a refusal too: the dialogs
        // in the dashboard that report a business failure this way are the same
        // routes, and treating the status as the only signal would print nothing.
        return Err(anyhow!("{}", failure_message(200, &response.body, required)));
    }
    envelope
        .data
        .ok_or_else(|| anyhow!("the gateway reported success without a payload"))
}

/// `GET`, decoded.
pub async fn get_json<T: DeserializeOwned>(
    client: &Client,
    path: &str,
    required: Option<Permission>,
) -> Result<T> {
    let response = client.send(HttpRequest::get(path)).await?;
    expect_ok(&response, required)
}

/// `POST` with a JSON body, decoded.
pub async fn post_json<T: DeserializeOwned>(
    client: &Client,
    path: &str,
    body: serde_json::Value,
    required: Option<Permission>,
) -> Result<T> {
    let response = client.send(HttpRequest::post(path).with_body(body)).await?;
    expect_ok(&response, required)
}

#[cfg(test)]
mod tests {
    use super::*;
    use wp_types::Permission;

    /// The exact body `requirePermission` answers with (apps/api/src/middleware/roles.ts).
    fn forbidden(permission: &str) -> String {
        format!(
            r#"{{"success":false,"error":{{"code":"FORBIDDEN","message":"Missing permission: {permission}"}}}}"#
        )
    }

    /// A role without `accounts.view` must be told which permission it lacks.
    /// "Request failed with status code 403" was the TS CLI's answer and it is
    /// unactionable: the operator cannot tell a missing grant from a broken route.
    #[test]
    fn a_403_renders_as_the_permission_the_role_lacks() {
        let line = failure_message(403, &forbidden("accounts.view"), Some(Permission::AccountsView));
        assert_eq!(line, "your role lacks accounts.view");
    }

    /// The body is the authority, not the caller's guess: if we asked for a gate
    /// the route does not enforce, the server's sentence wins.
    #[test]
    fn the_envelope_wins_over_the_callers_guess() {
        let line = failure_message(403, &forbidden("accounts.view"), Some(Permission::ModelsView));
        assert_eq!(line, "your role lacks accounts.view");
    }

    /// A `FORBIDDEN` body whose message is empty still names the gate we asked
    /// for, rather than degrading to a generic failure.
    #[test]
    fn a_forbidden_body_without_the_sentence_still_names_the_gate() {
        let body = r#"{"success":false,"error":{"code":"FORBIDDEN","message":""}}"#;
        assert_eq!(
            failure_message(403, body, Some(Permission::AccountsView)),
            "your role lacks accounts.view"
        );
    }

    /// A different 403 code is not a permission problem, so it keeps the server's
    /// own sentence. Rewriting it as "your role lacks ..." would send someone to
    /// edit a role for a routing refusal.
    #[test]
    fn a_403_with_another_code_keeps_the_servers_message() {
        let body = r#"{"success":false,"error":{"code":"CONNECTION_NOT_ALLOWED","message":"No account is allowed for this provider"}}"#;
        assert_eq!(
            failure_message(403, body, Some(Permission::AccountsView)),
            "No account is allowed for this provider"
        );
    }

    /// An HTML error page from a proxy is still reportable.
    #[test]
    fn a_response_that_is_not_an_envelope_still_reports_the_status() {
        assert_eq!(
            failure_message(502, "<html>bad gateway</html>", None),
            "request failed with HTTP 502"
        );
    }

    /// `expect_ok` is the only door into a route's payload, so it must both return
    /// the data and refuse to invent one.
    #[test]
    fn expect_ok_returns_the_data_or_the_rendered_failure() {
        let good = HttpResponse { status: 200, body: r#"{"success":true,"data":[1,2]}"#.into() };
        assert_eq!(expect_ok::<Vec<u32>>(&good, None).expect("data"), vec![1, 2]);

        let denied = HttpResponse { status: 403, body: forbidden("accounts.view") };
        let error = expect_ok::<Vec<u32>>(&denied, Some(Permission::AccountsView)).unwrap_err();
        assert_eq!(format!("{error}"), "your role lacks accounts.view");
    }

    /// A business failure can arrive with HTTP 200; the envelope decides, not the
    /// status code.
    #[test]
    fn a_success_false_envelope_is_an_error_even_on_http_200() {
        let body = r#"{"success":false,"error":{"code":"TEST_FAILED","message":"upstream said no"}}"#;
        let response = HttpResponse { status: 200, body: body.into() };
        let error = expect_ok::<serde_json::Value>(&response, None).unwrap_err();
        assert_eq!(format!("{error}"), "upstream said no");
    }
}
