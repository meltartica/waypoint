//! `QuotaReader`: the one outbound call per metered provider.
//!
//! Ported from the fetch half of `apps/api/src/services/quota.ts`. `wp-admin` owns
//! which providers have a meter ([`wp_admin::quota::provider::METERED`]) and what the
//! payload *means*; this file owns the URL and the header set, which is provider
//! policy that changes without notice.
//!
//! ## Not every provider is here
//!
//! `opencode_zen` is pay-as-you-go credit with nothing to read, and the per-token
//! providers bill against a balance and publish no remaining figure. They answer
//! [`QuotaError`] with the sentence the page shows rather than a fake zero: a
//! permanent "unavailable" card is worse than an explanation.
//!
//! ## The credential never leaves the server in a log line
//!
//! Every header below is a credential. A failure returns the **status** and the
//! provider name, never the request or the response body, because both can quote the
//! token.

use futures::future::BoxFuture;
use reqwest::Client;
use serde_json::Value;
use wp_admin::quota::provider::{MeterAccount, QuotaReader};
use wp_admin::quota::types::QuotaError;
use wp_types::ProviderName;

/// How long a quota read may take. The Quota page is interactive, and a slow provider
/// must not hold the page open.
pub const TIMEOUT_MS: u64 = 10_000;

/// Copilot's internal user endpoint, which carries the two meter windows.
pub const COPILOT_URL: &str = "https://api.githubcopilot.com/copilot_internal/user";

/// The ChatGPT account usage surface, which is where Codex's rate-limit windows live.
pub const CODEX_URL: &str = "https://chatgpt.com/backend-api/wham/usage";

/// The OpenCode console meter for the Go plan.
pub const OPENCODE_GO_URL: &str = "https://opencode.ai/zen/go/v1/usage";

/// The production reader.
#[derive(Clone)]
pub struct HttpQuotaReader {
    http: Client,
}

impl HttpQuotaReader {
    /// Build it with the documented deadline.
    pub fn new() -> Self {
        Self::with_timeout(TIMEOUT_MS)
    }

    /// Build it with an explicit deadline.
    pub fn with_timeout(timeout_ms: u64) -> Self {
        let http = Client::builder()
            .timeout(std::time::Duration::from_millis(timeout_ms))
            .build()
            .unwrap_or_default();
        Self { http }
    }

    /// The URL and headers for one provider, or the sentence explaining why there is
    /// none.
    ///
    /// Split out from the request so the header set is assertable without a socket:
    /// it is the part that carries credentials.
    pub fn request_for(
        provider: ProviderName,
        account: &MeterAccount<'_>,
    ) -> Result<(String, Vec<(String, String)>), QuotaError> {
        match provider {
            ProviderName::GithubCopilot => {
                let token = account.access_token.ok_or_else(|| {
                    QuotaError::new("This Copilot account has no OAuth token, so its meter cannot be read.")
                })?;
                Ok((
                    COPILOT_URL.to_owned(),
                    vec![
                        ("authorization".to_owned(), format!("token {token}")),
                        ("accept".to_owned(), "application/json".to_owned()),
                    ],
                ))
            }
            ProviderName::Codex => {
                let token = account.access_token.ok_or_else(|| {
                    QuotaError::new("This Codex account has no access token, so its meter cannot be read.")
                })?;
                let mut headers = vec![
                    ("authorization".to_owned(), format!("Bearer {token}")),
                    ("accept".to_owned(), "application/json".to_owned()),
                ];
                // One meter cannot work without the account id, and sending a bogus
                // one reads as an authentication failure.
                if let Some(org) = account.org_id {
                    headers.push(("chatgpt-account-id".to_owned(), org.to_owned()));
                }
                Ok((CODEX_URL.to_owned(), headers))
            }
            ProviderName::OpencodeGo => {
                // The console meter is cookie-authenticated; the API token does not
                // reach it.
                let cookie = account.session_cookie.ok_or_else(|| {
                    QuotaError::new(
                        "The OpenCode Go meter needs a console session cookie; this account has none.",
                    )
                })?;
                Ok((
                    OPENCODE_GO_URL.to_owned(),
                    vec![
                        ("cookie".to_owned(), cookie.to_owned()),
                        ("accept".to_owned(), "application/json".to_owned()),
                    ],
                ))
            }
            other => Err(QuotaError::new(wp_admin::quota::provider::no_quota_reason(other))),
        }
    }
}

impl Default for HttpQuotaReader {
    fn default() -> Self {
        Self::new()
    }
}

impl QuotaReader for HttpQuotaReader {
    fn read(
        &self,
        provider: ProviderName,
        account: &MeterAccount<'_>,
    ) -> BoxFuture<'_, Result<Value, QuotaError>> {
        // The borrowed material is copied out: `BoxFuture<'_>` elides to the `&self`
        // lifetime, so the future may not hold `account`.
        let material = OwnedMeter {
            access_token: account.access_token.map(str::to_owned),
            session_cookie: account.session_cookie.map(str::to_owned),
            org_id: account.org_id.map(str::to_owned),
        };
        let http = self.http.clone();
        Box::pin(async move {
            let borrowed = material.as_meter();
            let (url, headers) = HttpQuotaReader::request_for(provider, &borrowed)?;
            let mut request = http.get(url);
            for (name, value) in headers {
                request = request.header(name, value);
            }
            let response = request.send().await.map_err(|err| {
                // Timeout and unreachable are different problems for the operator.
                let reason = if err.is_timeout() {
                    "The provider did not answer in time."
                } else {
                    "The provider's usage surface is unreachable."
                };
                QuotaError::new(reason)
            })?;
            let status = response.status().as_u16();
            if (400..500).contains(&status) {
                return Err(QuotaError::new(format!(
                    "{provider} rejected the stored credential ({status}), so its meter cannot be read."
                )));
            }
            if !(200..300).contains(&status) {
                return Err(QuotaError::new(format!(
                    "{provider} answered {status} on its usage surface."
                )));
            }
            response.json::<Value>().await.map_err(|_| {
                QuotaError::new("The provider's usage surface answered something that is not JSON.")
            })
        })
    }
}

/// The owned copy of a [`MeterAccount`], so a future can outlive the borrow.
#[derive(Debug, Clone, Default)]
pub struct OwnedMeter {
    /// The OAuth access token.
    pub access_token: Option<String>,
    /// The browser cookie.
    pub session_cookie: Option<String>,
    /// The workspace/console id.
    pub org_id: Option<String>,
}

impl OwnedMeter {
    /// Borrow it as the shape `request_for` takes.
    pub fn as_meter(&self) -> MeterAccount<'_> {
        MeterAccount {
            access_token: self.access_token.as_deref(),
            session_cookie: self.session_cookie.as_deref(),
            org_id: self.org_id.as_deref(),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn account<'a>(
        access: Option<&'a str>,
        cookie: Option<&'a str>,
        org: Option<&'a str>,
    ) -> MeterAccount<'a> {
        MeterAccount { access_token: access, session_cookie: cookie, org_id: org }
    }

    /// Only the three metered providers have a URL, and the unmetered ones answer with
    /// the sentence the page shows instead of a fake reading.
    #[test]
    fn only_the_metered_providers_have_a_request() {
        let material = account(Some("tok"), Some("sid"), Some("org"));
        assert!(HttpQuotaReader::request_for(ProviderName::GithubCopilot, &material).is_ok());
        assert!(HttpQuotaReader::request_for(ProviderName::Codex, &material).is_ok());
        assert!(HttpQuotaReader::request_for(ProviderName::OpencodeGo, &material).is_ok());

        let err = HttpQuotaReader::request_for(ProviderName::Openai, &material).expect_err("no meter");
        assert!(err.reason.contains("balance"), "the page must say why: {}", err.reason);
        let zen = HttpQuotaReader::request_for(ProviderName::OpencodeZen, &material).expect_err("no meter");
        assert!(zen.reason.contains("pay-as-you-go"));
    }

    /// A missing credential is a named refusal, not a request with an empty header:
    /// the second reads as an authentication failure and hides the real cause.
    #[test]
    fn a_missing_credential_is_named_before_the_request() {
        let empty = account(None, None, None);
        for provider in [ProviderName::GithubCopilot, ProviderName::Codex, ProviderName::OpencodeGo] {
            let err = HttpQuotaReader::request_for(provider, &empty).expect_err("no credential");
            assert!(err.reason.contains("cookie") || err.reason.contains("token"), "{}", err.reason);
        }
    }

    /// The account id rides along for Codex when the row has one, because the surface
    /// needs it and a bogus value reads as an auth failure.
    #[test]
    fn the_codex_account_id_is_forwarded_when_the_row_has_one() {
        let with_org = account(Some("tok"), None, Some("acct-1"));
        let (_, headers) = HttpQuotaReader::request_for(ProviderName::Codex, &with_org).expect("ok");
        assert!(headers.iter().any(|(name, value)| name == "chatgpt-account-id" && value == "acct-1"));

        let without = account(Some("tok"), None, None);
        let (_, headers) = HttpQuotaReader::request_for(ProviderName::Codex, &without).expect("ok");
        assert!(!headers.iter().any(|(name, _)| name == "chatgpt-account-id"));
    }
}
