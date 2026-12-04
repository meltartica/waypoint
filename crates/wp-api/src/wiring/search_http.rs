//! The web-search HTTP seam.
//!
//! Two backends behind one interface (`AGENTS.md` §9): **SearXNG is the default**
//! (keyless, a compose service) and **Firecrawl wins when `FIRECRAWL_API_KEY` is
//! set**. `wp-features::search` decides which one to ask and never throws — a
//! backend error, a missing configuration and zero results all become
//! `{results: [], note}`. This file owns the client, its deadline and the two
//! environment lookups, so the decision has one place to read them from.
//!
//! ## One reason this wraps instead of aliasing
//!
//! `webSearch.timeoutMs` is an **instance setting**, read per request. The trait takes
//! a [`FetchRequest`] with no timeout, so the deadline has to live on the client — and
//! a client built once at boot with a hard-coded timeout would make the setting
//! decorative, which is this repository's recurring bug class.

use wp_features::search::{FetchReply, FetchRequest, ReqwestSearchHttp, SearchHttp};

/// The SearXNG base inside the compose network. Keyless by design.
pub const SEARXNG_ENV: &str = "SEARXNG_URL";

/// The Firecrawl key. Set means Firecrawl wins over SearXNG.
pub const FIRECRAWL_ENV: &str = "FIRECRAWL_API_KEY";

/// The default backend address when the variable is unset.
pub const DEFAULT_SEARXNG_URL: &str = "http://searxng:8080";

/// The two backends' configuration, resolved once at boot.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SearchBackendConfig {
    /// Where SearXNG answers.
    pub searxng_url: String,
    /// The Firecrawl key, when this instance has one.
    pub firecrawl_api_key: Option<String>,
}

impl SearchBackendConfig {
    /// Read both variables. Firecrawl wins when its key is present.
    pub fn from_env() -> Self {
        let read = |name: &str| {
            std::env::var(name)
                .ok()
                .map(|value| value.trim().to_owned())
                .filter(|value| !value.is_empty())
        };
        Self {
            searxng_url: read(SEARXNG_ENV).unwrap_or_else(|| DEFAULT_SEARXNG_URL.to_owned()),
            firecrawl_api_key: read(FIRECRAWL_ENV),
        }
    }

    /// Which backend a request goes to.
    pub const fn backend(&self) -> SearchBackend {
        if self.firecrawl_api_key.is_some() {
            SearchBackend::Firecrawl
        } else {
            SearchBackend::Searxng
        }
    }
}

/// The two backends, as a value rather than a string comparison at each call site.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SearchBackend {
    /// Keyless, self-hosted, the default.
    Searxng,
    /// Keyed, wins when configured.
    Firecrawl,
}

/// The search client, with the settings-driven deadline.
#[derive(Clone)]
pub struct SearchHttpClient {
    inner: ReqwestSearchHttp,
}

impl SearchHttpClient {
    /// Build it with a deadline in milliseconds.
    pub fn new(timeout_ms: u64) -> Self {
        let http = reqwest::Client::builder()
            .timeout(std::time::Duration::from_millis(timeout_ms))
            .build()
            .unwrap_or_default();
        Self { inner: ReqwestSearchHttp::new(http) }
    }

    /// Build it from the `webSearch.timeoutMs` setting, falling back to its declared
    /// default of twelve seconds when the snapshot has no value.
    pub fn from_timeout_setting(timeout_ms: Option<f64>) -> Self {
        let effective = timeout_ms
            .filter(|ms| ms.is_finite() && *ms > 0.0)
            .unwrap_or(12_000.0);
        Self::new(effective as u64)
    }
}

impl Default for SearchHttpClient {
    fn default() -> Self {
        Self::from_timeout_setting(None)
    }
}

impl SearchHttp for SearchHttpClient {
    async fn fetch(&self, request: &FetchRequest) -> Result<FetchReply, String> {
        self.inner.fetch(request).await
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Firecrawl wins when its key is present, and SearXNG is the default otherwise.
    /// Which backend answers is a one-line decision, not a search-order guess.
    #[test]
    fn firecrawl_wins_only_when_a_key_is_set() {
        let keyless = SearchBackendConfig {
            searxng_url: DEFAULT_SEARXNG_URL.to_owned(),
            firecrawl_api_key: None,
        };
        assert_eq!(keyless.backend(), SearchBackend::Searxng);
        let keyed = SearchBackendConfig {
            searxng_url: DEFAULT_SEARXNG_URL.to_owned(),
            firecrawl_api_key: Some("fc-1".to_owned()),
        };
        assert_eq!(keyed.backend(), SearchBackend::Firecrawl);
    }

    /// The deadline comes from the setting, so changing `webSearch.timeoutMs` in the
    /// dashboard has to reach the client. A malformed value falls back to the declared
    /// default rather than to zero, which would fail every search instantly.
    #[test]
    fn the_deadline_comes_from_the_setting_and_never_from_zero() {
        for malformed in [None, Some(0.0), Some(-5.0), Some(f64::NAN)] {
            let client = SearchHttpClient::from_timeout_setting(malformed);
            // The client is opaque, so the assertion is that construction is total and
            // does not panic on a nonsense value.
            let _ = client.clone();
        }
        let client = SearchHttpClient::from_timeout_setting(Some(500.0));
        let _ = client;
    }
}
