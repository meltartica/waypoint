//! The API's client for the sandbox container: `POST {PYTHON_SANDBOX_URL}/run`.
//!
//! **There is no HTTP route for this feature.** The sandbox is not a surface the
//! gateway exposes; it is a container the gateway calls, on an internal-only network,
//! and the model reaches it through the tool loop. Porting that as a route would have
//! published `run arbitrary python` to anything that can reach the API.
//!
//! The exchange is behind [`SandboxHttp`] so the failure paths — unconfigured, HTTP
//! error, transport error, deadline — are provable with no container running. That is
//! the point of the trait: the interesting behaviour is what a *broken* sandbox
//! produces, and it cannot be arranged by starting a healthy one.

use crate::sandbox::limits::FETCH_TIMEOUT_MS;

/// One HTTP answer from the container.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SandboxReply {
    /// Status code.
    pub status: u16,
    /// The body, as text.
    pub body: String,
}

impl SandboxReply {
    /// True for a 2xx.
    pub const fn is_ok(&self) -> bool {
        self.status >= 200 && self.status < 300
    }
}

/// Why the container could not be asked at all.
#[derive(Debug, Clone, Copy, PartialEq, Eq, thiserror::Error)]
pub enum SandboxFault {
    /// `PYTHON_SANDBOX_URL` is unset: this instance has no sandbox.
    #[error("the python sandbox is not configured on this instance")]
    Unconfigured,
    /// The deadline passed. Distinct from unreachable, because the script may have
    /// run and the model should be told the wall clock, not the network.
    #[error("the sandbox did not answer within {0}ms")]
    TimedOut(u64),
    /// Nothing answered: DNS, refused connection, a container that is down.
    #[error("the python sandbox container is unreachable")]
    Unreachable,
}

/// One round trip to the container.
#[allow(async_fn_in_trait)] // awaited in place; never boxed as a `dyn`
pub trait SandboxHttp {
    /// POST `body` to `url` with the API-side deadline.
    async fn post(
        &self,
        url: &str,
        body: &str,
        timeout_ms: u64,
    ) -> Result<SandboxReply, SandboxFault>;
}

/// The sandbox client: a base URL that may be absent, and a transport.
#[derive(Debug, Clone)]
pub struct SandboxClient<H: SandboxHttp> {
    base_url: Option<String>,
    http: H,
}

impl<H: SandboxHttp> SandboxClient<H> {
    /// Build one. `base_url` is `PYTHON_SANDBOX_URL`; `None` or blank means this
    /// instance has no sandbox, which is a state rather than an error.
    pub fn new(base_url: Option<String>, http: H) -> Self {
        let base_url = base_url
            .map(|url| url.trim().to_owned())
            .filter(|url| !url.is_empty());
        Self { base_url, http }
    }

    /// Whether a sandbox is configured.
    pub fn configured(&self) -> bool {
        self.base_url.is_some()
    }

    /// The `POST /run` URL. One trailing slash is trimmed, so a configured
    /// `http://sandbox-python:3988/` does not become `//run`.
    pub fn run_url(&self) -> Option<String> {
        self.base_url
            .as_deref()
            .map(|base| format!("{}/run", base.trim_end_matches('/')))
    }

    /// The API-side deadline, exposed so the tests and the tool text agree.
    pub const fn fetch_timeout_ms(&self) -> u64 {
        FETCH_TIMEOUT_MS
    }

    /// Ask the container to run one body.
    pub async fn post(&self, body: &str) -> Result<SandboxReply, SandboxFault> {
        let url = self.run_url().ok_or(SandboxFault::Unconfigured)?;
        self.http.post(&url, body, FETCH_TIMEOUT_MS).await
    }
}

/// The real transport.
#[derive(Debug, Clone, Default)]
pub struct ReqwestSandboxHttp {
    client: reqwest::Client,
}

impl ReqwestSandboxHttp {
    /// Build one over a pre-configured reqwest client.
    pub const fn new(client: reqwest::Client) -> Self {
        Self { client }
    }
}

impl SandboxHttp for ReqwestSandboxHttp {
    async fn post(&self, url: &str, body: &str, timeout_ms: u64) -> Result<SandboxReply, SandboxFault> {
        let response = self
            .client
            .post(url)
            .header("Content-Type", "application/json")
            .timeout(std::time::Duration::from_millis(timeout_ms))
            .body(body.to_owned())
            .send()
            .await
            .map_err(|err| {
                if err.is_timeout() {
                    SandboxFault::TimedOut(timeout_ms)
                } else {
                    SandboxFault::Unreachable
                }
            })?;
        let status = response.status().as_u16();
        let body = response.text().await.unwrap_or_default();
        Ok(SandboxReply { status, body })
    }
}

/// A transport that answers with fixed values, for the tests.
#[cfg(test)]
pub(crate) struct CannedSandbox {
    pub(crate) answer: Result<SandboxReply, SandboxFault>,
}

#[cfg(test)]
impl SandboxHttp for CannedSandbox {
    async fn post(
        &self,
        _url: &str,
        _body: &str,
        _timeout_ms: u64,
    ) -> Result<SandboxReply, SandboxFault> {
        self.answer.clone()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// `/run` is appended to a base URL with or without a trailing slash, and an
    /// unset or blank variable is "no sandbox" rather than an empty URL.
    #[test]
    fn the_run_url_is_built_once_and_an_empty_variable_is_unconfigured() {
        let client = SandboxClient::new(Some("http://sandbox-python:3988/".into()), CannedSandbox {
            answer: Ok(SandboxReply { status: 200, body: "{}".into() }),
        });
        assert!(client.configured());
        assert_eq!(client.run_url().as_deref(), Some("http://sandbox-python:3988/run"));

        let blank = SandboxClient::new(Some("   ".into()), CannedSandbox {
            answer: Ok(SandboxReply { status: 200, body: "{}".into() }),
        });
        assert!(!blank.configured());
        assert_eq!(blank.run_url(), None);
    }

    /// An unconfigured instance never attempts a request, and says so rather than
    /// producing an empty run.
    #[tokio::test]
    async fn an_unconfigured_client_does_not_attempt_a_request() {
        let client = SandboxClient::new(None, CannedSandbox {
            answer: Err(SandboxFault::Unreachable),
        });
        assert_eq!(client.post("{}").await, Err(SandboxFault::Unconfigured));
    }
}
