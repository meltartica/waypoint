//! The Cap proof-of-work human check.
//!
//! Ported from `apps/api/src/services/captcha.ts` and `AGENTS.md` §7's paragraph on
//! it. Cap is not an image puzzle: the browser solves a small proof of work and
//! receives an opaque token, and only this module talks to the Cap server, to ask
//! one question — is this token one Cap minted and has not yet spent? Nothing here
//! validates a token locally; a token is not signed, it is a random string Cap
//! remembers and deletes on first use.
//!
//! ## The switch, and the half-configured case
//!
//! `CAP_SITE_KEY` **and** `CAP_SECRET_KEY`, both set, are the whole switch. Half
//! configured is a no-op, not a locked door: an operator who sets a site key and
//! forgets the secret still gets a working login page instead of a permanent 400.
//! The keys stay in the environment rather than in instance settings, because that
//! registry is readable and writable from the dashboard and the secret is a
//! credential.
//!
//! ## Failing closed, and the 200 it cannot read
//!
//! A captcha that silently stops checking when its verifier is unreachable is not a
//! gate, so an unreachable Cap answers **503 `CAPTCHA_UNAVAILABLE`**. The cost is
//! real and worth stating: while Cap is down nobody can sign in, including the
//! operator who would fix it — recovery is `docker compose restart cap`, or unset
//! the two variables.
//!
//! The subtle half is [`interpret_siteverify`]: Cap answers 200 only to mean yes and
//! carries its refusals in 4xx codes, so a 200 this client cannot read is not Cap
//! refusing a token — it is something else answering in Cap's place (a proxy page, a
//! changed response shape, a truncated body). Calling that `invalid` tells the user
//! to solve the widget again, the one action guaranteed to keep failing, and hides
//! an infrastructure fault behind a message about their browser.

use std::time::Duration;

use serde_json::Value;

use crate::BoxFuture;

/// Where Cap lives from the API's point of view: a compose service, because the
/// browser never calls Cap directly (nginx proxies `/cap/` so it stays one origin).
pub const DEFAULT_ENDPOINT: &str = "http://cap:3000";

/// How long a siteverify call may take before the check counts as unavailable.
pub const VERIFY_TIMEOUT: Duration = Duration::from_secs(5);

/// An enabled captcha.
///
/// `None` from [`CaptchaConfig::from_lookup`] means "no captcha on this instance",
/// which is the same state as before the feature existed.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CaptchaConfig {
    /// The public site key, which is in the widget markup anyway.
    pub site_key: String,
    /// The KEY secret (`sk-...`), never Cap's `ADMIN_KEY` and never returned.
    pub secret_key: String,
    /// Cap's base URL as the API container reaches it.
    pub endpoint: String,
}

impl CaptchaConfig {
    /// Resolve from an environment lookup. Enabled iff **both** keys are set.
    pub fn from_lookup(lookup: impl Fn(&str) -> Option<String>) -> Option<Self> {
        let read = |name: &str| lookup(name).map(|v| v.trim().to_owned()).filter(|v| !v.is_empty());
        let site_key = read("CAP_SITE_KEY")?;
        let secret_key = read("CAP_SECRET_KEY")?;
        let endpoint = read("CAP_ENDPOINT").unwrap_or_else(|| DEFAULT_ENDPOINT.to_owned());
        Some(Self {
            site_key,
            secret_key,
            endpoint: endpoint.trim_end_matches('/').to_owned(),
        })
    }

    /// The `siteverify` URL.
    ///
    /// Cap mounts it at `/:siteKey/siteverify` and the site key must be the one the
    /// token was minted for — it is also the token's first segment, so a mismatch is
    /// answered 404 rather than verified against another key.
    #[must_use]
    pub fn siteverify_url(&self) -> String {
        format!("{}/{}/siteverify", self.endpoint, self.site_key)
    }

    /// The path the *browser* uses for the widget.
    ///
    /// The site key is part of the path, not a parameter: the widget treats
    /// `data-cap-api-endpoint` as a prefix and appends `challenge`, so `/cap/` alone
    /// asks Cap for `POST /challenge` — a 404 that surfaces as "Internal server
    /// error". It is also never the secret key.
    #[must_use]
    pub fn widget_endpoint(&self) -> String {
        format!("/cap/{}/", self.site_key)
    }
}

/// What a siteverify answer means.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CaptchaOutcome {
    /// Cap minted this token and has not spent it.
    Ok,
    /// The token cannot be accepted. The user's problem: solve it again.
    Invalid,
    /// Cap did not answer, or answered something unreadable. The instance's problem.
    Unavailable,
}

/// What a siteverify response means.
///
/// Split from the request so it can be tested without a server, and because the three
/// outcomes need different answers. Every 4xx is `invalid` (Cap answers 400 for a
/// malformed token, 403 for an expired one, 404 for one it never saw or has already
/// spent). Everything else — 5xx, a timeout, an unparseable body, and a 200 without
/// `success: true` — is `unavailable`.
#[must_use]
pub fn interpret_siteverify(status: u16, body: Option<&Value>) -> CaptchaOutcome {
    let success = body
        .and_then(|value| value.get("success"))
        .and_then(Value::as_bool)
        .unwrap_or(false);
    if status == 200 && success {
        CaptchaOutcome::Ok
    } else if (400..500).contains(&status) {
        CaptchaOutcome::Invalid
    } else {
        CaptchaOutcome::Unavailable
    }
}

/// Why a human check failed, as the API answers it.
///
/// Three codes stay separate even though the client shows one message: in a log, one
/// is a client that never solved the widget, another is a token Cap refused, and the
/// third is Cap being down.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CaptchaRejectionCode {
    /// No token was submitted on a configured instance.
    Required,
    /// The token cannot be accepted.
    Failed,
    /// Cap did not answer; nothing the user does will help.
    Unavailable,
}

impl CaptchaRejectionCode {
    /// The stable machine code.
    #[must_use]
    pub const fn code(self) -> &'static str {
        match self {
            Self::Required => "CAPTCHA_REQUIRED",
            Self::Failed => "CAPTCHA_FAILED",
            Self::Unavailable => "CAPTCHA_UNAVAILABLE",
        }
    }

    /// 400 for a token the user can solve again, **503** when the instance is at
    /// fault — the status `AGENTS.md` names for a failing-closed captcha.
    #[must_use]
    pub const fn status(self) -> u16 {
        match self {
            Self::Required | Self::Failed => 400,
            Self::Unavailable => 503,
        }
    }

    /// The sentence the login page shows under the widget.
    #[must_use]
    pub const fn message(self) -> &'static str {
        match self {
            Self::Required => "Verify you are human, then try again.",
            Self::Failed => "That verification did not pass. Solve it again and retry.",
            Self::Unavailable => {
                "The human verification service is not responding. Try again in a moment."
            }
        }
    }
}

/// The outcome of the gate.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CaptchaGate {
    /// No captcha configured, or the token verified.
    Allow,
    /// Refuse, with the reason.
    Reject(CaptchaRejectionCode),
}

impl CaptchaGate {
    /// Whether the request may continue.
    #[must_use]
    pub const fn is_allowed(self) -> bool {
        matches!(self, Self::Allow)
    }

    /// The status to answer with: `None` when allowed.
    #[must_use]
    pub const fn status(self) -> Option<u16> {
        match self {
            Self::Allow => None,
            Self::Reject(code) => Some(code.status()),
        }
    }
}

/// Asks Cap about one token.
///
/// Asynchronous and object-safe so the login policy can take `&dyn CaptchaVerifier`
/// and a test can hand it a stub that answers without a server.
pub trait CaptchaVerifier: Send + Sync {
    /// Verify (and thereby spend) one token.
    fn verify<'a>(&'a self, token: &'a str) -> BoxFuture<'a, CaptchaOutcome>;
}

/// The gate itself: configured → a token is required and checked, otherwise a no-op.
pub async fn gate(
    config: Option<&CaptchaConfig>,
    token: Option<&str>,
    verifier: &dyn CaptchaVerifier,
) -> CaptchaGate {
    if config.is_none() {
        return CaptchaGate::Allow;
    }
    let submitted = token.map(str::trim).unwrap_or_default();
    if submitted.is_empty() {
        return CaptchaGate::Reject(CaptchaRejectionCode::Required);
    }
    match verifier.verify(submitted).await {
        CaptchaOutcome::Ok => CaptchaGate::Allow,
        CaptchaOutcome::Invalid => CaptchaGate::Reject(CaptchaRejectionCode::Failed),
        // Never fall through to `Allow`: an unanswerable check is a failed check.
        CaptchaOutcome::Unavailable => CaptchaGate::Reject(CaptchaRejectionCode::Unavailable),
    }
}

/// The HTTP client for Cap, held by the wiring crate for the process lifetime.
pub struct CapClient {
    config: CaptchaConfig,
    http: reqwest::Client,
}

impl CapClient {
    /// Build a client for an enabled captcha.
    pub fn new(config: CaptchaConfig) -> Self {
        Self {
            config,
            http: reqwest::Client::new(),
        }
    }

    /// The configuration this client verifies against.
    #[must_use]
    pub fn config(&self) -> &CaptchaConfig {
        &self.config
    }

    /// Ask Cap, consuming the token. **Never** answers `Ok` on a transport failure.
    pub async fn siteverify(&self, token: &str) -> CaptchaOutcome {
        let body = serde_json::json!({ "secret": self.config.secret_key, "response": token });
        let response = self
            .http
            .post(self.config.siteverify_url())
            .header(reqwest::header::ACCEPT, "application/json")
            .timeout(VERIFY_TIMEOUT)
            .json(&body)
            .send()
            .await;
        let Ok(response) = response else {
            return CaptchaOutcome::Unavailable;
        };
        let status = response.status().as_u16();
        // A non-JSON body is not a rejection; `interpret_siteverify` reads it as a
        // failure to answer rather than as a bad token.
        let payload: Option<Value> = response.json().await.ok();
        interpret_siteverify(status, payload.as_ref())
    }
}

impl CaptchaVerifier for CapClient {
    fn verify<'a>(&'a self, token: &'a str) -> BoxFuture<'a, CaptchaOutcome> {
        Box::pin(async move { self.siteverify(token).await })
    }
}

#[cfg(test)]
mod tests;
