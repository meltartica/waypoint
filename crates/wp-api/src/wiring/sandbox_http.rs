//! The python sandbox client: `POST {PYTHON_SANDBOX_URL}/run`.
//!
//! **There is no HTTP route for this feature**, and that is the design rather than an
//! omission: the sandbox is a container the gateway calls, on an internal-only
//! network, and the model reaches it through the tool loop. Publishing a route would
//! expose "run arbitrary python" to anything that can reach the API.
//!
//! `wp-features` already ships [`ReqwestSandboxHttp`] with its own tested failure
//! paths (unconfigured, HTTP error, transport error, deadline). This file owes the
//! **construction**: reading `PYTHON_SANDBOX_URL` once and passing it to
//! [`SandboxClient`], which turns a blank or missing value into "this instance has no
//! sandbox" — a state, not an error.
//!
//! ## The API-side deadline is deliberately longer than the container's
//!
//! 35s against the container's own 30s ceiling (`AGENTS.md` §9): the container must be
//! the one that reports a timeout, because it can say which rlimit or deadline was
//! hit, and the API's own fetch must not cut the connection before that answer
//! arrives.

use std::sync::Arc;

pub use wp_features::sandbox::ReqwestSandboxHttp;

use wp_features::sandbox::SandboxClient;

/// The environment variable that points at the container.
pub const ENV_VAR: &str = "PYTHON_SANDBOX_URL";

/// Build the client from the environment.
pub fn from_env() -> Arc<SandboxClient<ReqwestSandboxHttp>> {
    let base = std::env::var(ENV_VAR).ok();
    client(base)
}

/// Build the client from an explicit base URL, `None` meaning "not configured".
pub fn client(base_url: Option<String>) -> Arc<SandboxClient<ReqwestSandboxHttp>> {
    Arc::new(SandboxClient::new(base_url, ReqwestSandboxHttp::new(reqwest::Client::new())))
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A missing or blank variable is "no sandbox on this instance", which the tool
    /// loop reports to the model as a result rather than as a failed turn.
    #[test]
    fn an_unset_or_blank_url_is_an_unconfigured_client() {
        for base in [None, Some(String::new()), Some("   ".to_owned())] {
            let client = client(base);
            assert!(!client.configured(), "blank must not look configured");
            assert!(client.run_url().is_none());
        }
    }

    /// A configured base gets exactly one `/run`, with a trailing slash trimmed so
    /// `http://sandbox-python:3988/` does not become `//run`.
    #[test]
    fn a_configured_base_builds_one_run_url() {
        let client = client(Some("http://sandbox-python:3988/".to_owned()));
        assert!(client.configured());
        assert_eq!(client.run_url().as_deref(), Some("http://sandbox-python:3988/run"));
        assert_eq!(client.fetch_timeout_ms(), wp_features::sandbox::limits::FETCH_TIMEOUT_MS);
        assert!(client.fetch_timeout_ms() > 30_000, "longer than the container's own ceiling");
    }
}
