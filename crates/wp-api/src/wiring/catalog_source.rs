//! `CatalogSource`: the models.dev payload.
//!
//! Ported from the fetch half of `apps/api/src/services/pricing.ts`. `wp-admin` owns
//! when to refresh ([`wp_admin::pricing::sync::refresh_if_stale`], where interval
//! `0` disables the refresh **and its outbound calls**) and what a payload means
//! ([`wp_admin::pricing::parse_catalog`]). This file owns the URL and one deadline.
//!
//! ## Two triggers, both load-bearing
//!
//! `AGENTS.md` §9: a fresh database has no price rows at all, and
//! `build_model_catalog` can only name and route a model that has one — so a stale
//! snapshot makes an upstream model **invisible and unroutable**, which is
//! indistinguishable from a model that does not exist. Hence a refresh on boot and on
//! a timer.
//!
//! ## A failure is `Unavailable`, never a panic
//!
//! A timer that threw would take down a healthy server because models.dev was slow.
//! The caller logs and waits for the next tick; the install stays in the state it was
//! already in.

use futures::future::BoxFuture;
use reqwest::Client;
use serde_json::Value;
use wp_admin::pricing::CatalogSource;
use wp_admin::Error;

/// The public models.dev snapshot, which is a single JSON object keyed by provider.
pub const MODELS_DEV_URL: &str = "https://models.dev/api.json";

/// How long the refresh may take. It is a background timer, so a generous ceiling
/// costs nothing and a short one would fail on a slow link.
pub const TIMEOUT_MS: u64 = 30_000;

/// The production catalog source.
#[derive(Clone)]
pub struct HttpCatalogSource {
    http: Client,
    url: String,
}

impl HttpCatalogSource {
    /// Build it against models.dev.
    pub fn new() -> Self {
        Self::at(MODELS_DEV_URL)
    }

    /// Build it against an explicit URL, for a mirror or a test that never fires.
    pub fn at(url: impl Into<String>) -> Self {
        let http = Client::builder()
            .timeout(std::time::Duration::from_millis(TIMEOUT_MS))
            .build()
            .unwrap_or_default();
        Self { http, url: url.into() }
    }

    /// The URL this source reads.
    pub fn url(&self) -> &str {
        &self.url
    }
}

impl Default for HttpCatalogSource {
    fn default() -> Self {
        Self::new()
    }
}

impl CatalogSource for HttpCatalogSource {
    fn fetch(&self) -> BoxFuture<'_, Result<Value, Error>> {
        Box::pin(async move {
            let response = self
                .http
                .get(&self.url)
                .header(reqwest::header::ACCEPT, "application/json")
                .send()
                .await
                .map_err(|err| Error::Unavailable {
                    what: if err.is_timeout() {
                        "the price snapshot did not arrive in time".to_owned()
                    } else {
                        "the price snapshot is unreachable".to_owned()
                    },
                })?;
            let status = response.status().as_u16();
            if !(200..300).contains(&status) {
                return Err(Error::Unavailable {
                    what: format!("the price snapshot answered {status}"),
                });
            }
            response.json::<Value>().await.map_err(|_| Error::Unavailable {
                what: "the price snapshot is not JSON".to_owned(),
            })
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The URL is the documented one and it is a single JSON document: a per-provider
    /// fan-out would multiply the outbound calls the `interval = 0` switch exists to
    /// silence.
    #[test]
    fn the_source_is_one_documented_url() {
        assert_eq!(HttpCatalogSource::new().url(), MODELS_DEV_URL);
        assert!(MODELS_DEV_URL.starts_with("https://models.dev/"));
        assert!(MODELS_DEV_URL.ends_with(".json"));
        assert_eq!(TIMEOUT_MS, 30_000);
    }
}
