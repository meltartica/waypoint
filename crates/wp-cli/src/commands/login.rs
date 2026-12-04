//! `waypoint login`: the one command that mints a session.
//!
//! The order matters and is not ours to choose: the server checks the **human
//! check before the password** (captcha, then bcrypt, then 2FA), because bcrypt at
//! cost 12 is expensive enough that a password-first order lets anyone spend the
//! instance's CPU on unverified requests. Two consequences for a CLI:
//!
//! 1. **Ask `/auth/captcha` first.** It is public, it needs no session, and it is
//!    the only way to learn whether a Cap proof-of-work widget stands in front of
//!    the password. A terminal cannot solve that widget: it is a browser challenge
//!    with a JS runner. So when `enabled` is true this command **refuses before
//!    sending a password** and says why, instead of posting and having the server
//!    answer `CAPTCHA_REQUIRED`, which reads like "your password was wrong".
//! 2. **A rejected login is not retried.** [`crate::client::should_refresh`]
//!    excludes `/auth/login`, so the 401 is printed once. The dashboard retried a
//!    rejected login with the same already-spent Cap token, and the user was told
//!    to solve the widget again for a password they had simply typed wrong.
//!
//! This is the only command that writes credentials; everything else reads them.

use anyhow::{anyhow, Result};
use serde::Deserialize;

use crate::cli::LoginArgs;
use crate::client::Client;
use crate::http::Session;
use crate::commands::{get_json, post_json};
use crate::output::Output;

/// What `GET /auth/captcha` reports. Public by design: the login page needs it
/// before anyone has a session.
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CaptchaStatus {
    /// True when the instance demands a human check, which is exactly when
    /// `CAP_SITE_KEY` and `CAP_SECRET_KEY` are both set.
    #[serde(default)]
    pub enabled: bool,
    /// The published site key. Never the secret.
    #[serde(default)]
    pub site_key: Option<String>,
    /// The widget's endpoint, which is what a browser would load.
    #[serde(default)]
    pub api_endpoint: Option<String>,
}

/// What this CLI can do about the instance's human check.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum LoginRoute {
    /// No human check is configured: post the credentials.
    PostCredentials,
    /// A proof-of-work widget stands in front of the password.
    HumanCheckRequired,
}

/// Decide, from `/auth/captcha` alone, whether a password may be sent.
///
/// Kept as a pure function on purpose: this decision is the difference between an
/// honest refusal and a confusing "invalid credentials", so it is tested without a
/// transport.
pub fn classify_captcha(status: &CaptchaStatus) -> LoginRoute {
    if status.enabled {
        LoginRoute::HumanCheckRequired
    } else {
        LoginRoute::PostCredentials
    }
}

/// The line shown when the instance requires a human check.
///
/// It names the widget endpoint when the server published one, because that is
/// the only concrete thing an operator can act on: it says "this instance has Cap
/// switched on", not "the CLI is broken".
pub fn captcha_refusal(status: &CaptchaStatus) -> String {
    let where_to_solve = status
        .api_endpoint
        .clone()
        .filter(|endpoint| !endpoint.trim().is_empty())
        .map(|endpoint| format!(" ({endpoint})"))
        .unwrap_or_default();
    format!(
        "this instance requires a human check: a Cap proof-of-work widget{where_to_solve} \
         that a terminal cannot solve, so no password was sent. Sign in through the web \
         dashboard instead, or unset CAP_SITE_KEY and CAP_SECRET_KEY on the gateway to \
         disable the check. Nothing was retried."
    )
}

/// Run `waypoint login`.
pub async fn run(client: &Client, args: &LoginArgs, out: Output) -> Result<()> {
    let captcha: CaptchaStatus = get_json(client, "/auth/captcha", None).await?;
    if classify_captcha(&captcha) == LoginRoute::HumanCheckRequired {
        return Err(anyhow!("{}", captcha_refusal(&captcha)));
    }

    let mut body = serde_json::json!({ "email": args.email, "password": args.password });
    if let Some(code) = args.code.as_deref().filter(|c| !c.trim().is_empty()) {
        body["code"] = serde_json::Value::String(code.trim().to_owned());
    }

    // No `required` permission: `/auth/*` is public, and a 401 here is the
    // credential check itself, which `should_refresh` already refuses to renew.
    let session: Session = post_json(client, "/auth/login", body, None).await?;
    client.adopt_session(&session)?;

    if out.is_json() {
        let summary = serde_json::json!({
            "email": args.email,
            "apiUrl": client.base_url(),
            "loggedIn": true,
        });
        println!("{}", out.json_value(&summary)?);
    } else {
        println!("✓ Logged in successfully");
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::client::Client;
    use crate::http::fake::FakeTransport;
    use crate::config::MemoryStore;
    use std::sync::Arc;

    fn captcha_body(enabled: bool) -> String {
        let data = if enabled {
            r#"{"enabled":true,"siteKey":"site-key","apiEndpoint":"/cap/site-key/"}"#
        } else {
            r#"{"enabled":false,"siteKey":null,"apiEndpoint":null}"#
        };
        format!(r#"{{"success":true,"data":{data}}}"#)
    }

    fn args() -> LoginArgs {
        LoginArgs { email: "a@b.c".to_owned(), password: "hunter2".to_owned(), code: None }
    }

    fn client(transport: FakeTransport) -> (Client, Arc<MemoryStore>) {
        let store = Arc::new(MemoryStore::new());
        let client = Client::new("http://gw.test".to_owned(), Arc::new(transport), store.clone());
        (client, store)
    }

    /// The invariant: on an instance with Cap switched on, no password is sent.
    /// Posting anyway costs a bcrypt and produces `CAPTCHA_REQUIRED`, which users
    /// (and their colleagues) read as a wrong password.
    #[tokio::test]
    async fn a_human_check_is_reported_before_any_password_is_sent() {
        let transport = FakeTransport::new(|req: &crate::http::HttpRequest| {
            if req.path == "/auth/captcha" {
                crate::http::HttpResponse { status: 200, body: captcha_body(true) }
            } else {
                crate::http::HttpResponse { status: 401, body: "{}".to_owned() }
            }
        });
        let (client, store) = client(transport);

        let error = run(&client, &args(), Output::new(false)).await.expect_err("must refuse");

        let message = format!("{error}");
        assert!(message.contains("human check"), "{message}");
        assert!(message.contains("/cap/site-key/"), "names the widget: {message}");
        // Exactly one request: the probe. No password left the process.
        assert_eq!(store.snapshot(), None);
    }

    /// The probe is the only call on a captcha instance, asserted through the
    /// transport log rather than the store, so "it refused" cannot pass while
    /// still having posted the credentials.
    #[tokio::test]
    async fn the_password_post_never_happens_when_the_check_is_on() {
        let transport = FakeTransport::new(|_| crate::http::HttpResponse {
            status: 200,
            body: captcha_body(true),
        });
        let (client, _store) = client(transport.clone());
        let _ = run(&client, &args(), Output::new(false)).await;

        assert_eq!(transport.calls(), vec!["GET /auth/captcha".to_owned()]);
    }

    /// A rejected login is printed once, with the server's sentence, and nothing
    /// is stored. This is the CLI-side half of the web interceptor rule.
    #[tokio::test]
    async fn a_rejected_login_is_reported_once_and_stores_nothing() {
        let transport = FakeTransport::new(|req: &crate::http::HttpRequest| {
            if req.path == "/auth/captcha" {
                crate::http::HttpResponse { status: 200, body: captcha_body(false) }
            } else {
                crate::http::HttpResponse {
                    status: 401,
                    body: r#"{"success":false,"error":{"code":"LOGIN_FAILED","message":"Invalid credentials"}}"#
                        .to_owned(),
                }
            }
        });
        let (client, store) = client(transport.clone());

        let error = run(&client, &args(), Output::new(false)).await.expect_err("must fail");

        assert_eq!(format!("{error}"), "Invalid credentials");
        assert_eq!(transport.count("/auth/login"), 1, "one attempt, no replay");
        assert_eq!(transport.count("/auth/refresh"), 0, "a credential check is not renewed");
        assert_eq!(store.snapshot(), None);
    }

    /// With no human check configured the command posts once and persists the
    /// session: the normal path has to work, or every other command is useless.
    #[tokio::test]
    async fn a_plain_instance_posts_the_credentials_and_stores_the_session() {
        let transport = FakeTransport::new(|req: &crate::http::HttpRequest| match req.path.as_str() {
            "/auth/captcha" => crate::http::HttpResponse { status: 200, body: captcha_body(false) },
            _ => crate::http::HttpResponse {
                status: 200,
                body: r#"{"success":true,"data":{"accessToken":"access-1","refreshToken":"refresh-1","expiresIn":86400}}"#
                    .to_owned(),
            },
        });
        let (client, store) = client(transport.clone());

        run(&client, &args(), Output::new(true)).await.expect("login");

        assert_eq!(transport.count("/auth/login"), 1);
        let stored = store.snapshot().expect("session saved");
        assert_eq!(stored.access_token.unwrap().expose(), "access-1");
        assert_eq!(stored.api_url, "http://gw.test");
        assert!(client.has_session());
    }

    /// The classifier is the decision, so it is tested directly for both branches.
    #[test]
    fn the_classifier_reads_only_the_enabled_flag() {
        let enabled = CaptchaStatus { enabled: true, site_key: Some("k".into()), api_endpoint: None };
        let disabled = CaptchaStatus { enabled: false, site_key: None, api_endpoint: Some("/cap/k/".into()) };
        assert_eq!(classify_captcha(&enabled), LoginRoute::HumanCheckRequired);
        assert_eq!(classify_captcha(&disabled), LoginRoute::PostCredentials);
        assert_eq!(classify_captcha(&CaptchaStatus::default()), LoginRoute::PostCredentials);
    }
}
