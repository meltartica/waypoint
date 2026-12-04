//! The discovery document and JWKS, cached with the instance's TTLs.
//!
//! Ported from `discover` / `signingKey` in `apps/api/src/services/oidc.ts`. Two
//! caches, not one: the metadata document names the endpoints, and the JWKS is the
//! provider's **rotating** key set, so a shorter key cache follows a rotation sooner at
//! the cost of more traffic. Both TTLs are instance settings
//! (`oidc.metadataTtlMs` 1h, `oidc.jwksTtlMs` 30m), and both are injected here rather
//! than read from the environment, so the cache is testable without a clock.
//!
//! ## The two things that must not be skipped
//!
//! - **The discovered `issuer` must equal the configured one.** Without that check a
//!   discovery document could point the endpoints somewhere else while `iss` validation
//!   still compared against the configured string — the endpoints and the check would
//!   then be about two different providers.
//! - **A `kid` the cache does not hold forces a refetch.** A provider rotates keys on
//!   its own schedule, and serving the cached set until its TTL expires turns a healthy
//!   rotation into a window of rejected logins.

use std::sync::{Arc, Mutex};

use serde_json::Value;

use super::verify::{parse_jwks, Jwk};
use super::{OidcConfig, OidcError};
use crate::BoxFuture;

/// Default lifetime of the metadata document, in milliseconds.
pub const METADATA_TTL_MS: i64 = 3_600_000;

/// Default lifetime of the key set, in milliseconds.
pub const JWKS_TTL_MS: i64 = 1_800_000;

/// The endpoints a login needs, from `/.well-known/openid-configuration`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Metadata {
    /// The issuer the document claims, checked against the configured one.
    pub issuer: String,
    /// Where the browser is sent.
    pub authorization_endpoint: String,
    /// Where the code is exchanged.
    pub token_endpoint: String,
    /// Where the signing keys are published.
    pub jwks_uri: String,
    /// Optional userinfo endpoint.
    pub userinfo_endpoint: Option<String>,
    /// The algorithms the provider says it signs id_tokens with.
    pub signing_algorithms: Vec<String>,
}

impl Metadata {
    /// Parse and validate a discovery document.
    ///
    /// The three endpoints are required; a document missing one is not a discovery
    /// document, and continuing with an empty string produces a request to the issuer
    /// root that fails in a way nobody can read.
    pub fn from_json(value: &Value) -> Result<Self, OidcError> {
        let text = |field: &'static str| -> Result<String, OidcError> {
            value
                .get(field)
                .and_then(Value::as_str)
                .map(str::to_owned)
                .filter(|found| !found.is_empty())
                .ok_or(OidcError::BadMetadata(field))
        };
        Ok(Self {
            issuer: value
                .get("issuer")
                .and_then(Value::as_str)
                .unwrap_or_default()
                .trim_end_matches('/')
                .to_owned(),
            authorization_endpoint: text("authorization_endpoint")?,
            token_endpoint: text("token_endpoint")?,
            jwks_uri: text("jwks_uri")?,
            userinfo_endpoint: value
                .get("userinfo_endpoint")
                .and_then(Value::as_str)
                .map(str::to_owned),
            signing_algorithms: value
                .get("id_token_signing_alg_values_supported")
                .and_then(Value::as_array)
                .map(|list| {
                    list.iter()
                        .filter_map(Value::as_str)
                        .map(str::to_owned)
                        .collect()
                })
                .unwrap_or_default(),
        })
    }
}

/// The outbound HTTP this crate needs, implemented by the wiring crate.
pub trait OidcTransport: Send + Sync {
    /// `GET` a URL and parse a JSON object.
    fn get_json<'a>(&'a self, url: &'a str) -> BoxFuture<'a, Result<Value, OidcError>>;

    /// `POST` a form body, optionally with HTTP Basic client authentication, and parse
    /// a JSON object. A non-2xx answer is `Err(OidcError::TokenExchange { status })`.
    fn post_form<'a>(
        &'a self,
        url: &'a str,
        form: &'a str,
        basic_auth: Option<(&'a str, &'a str)>,
    ) -> BoxFuture<'a, Result<Value, OidcError>>;
}

/// What `/auth/captcha`-style configuration reads: the metadata cache.
type Cached<T> = Mutex<Option<(T, i64)>>;

/// The two cached documents.
pub struct Discovery {
    transport: Arc<dyn OidcTransport>,
    metadata_ttl_ms: i64,
    jwks_ttl_ms: i64,
    metadata: Cached<Metadata>,
    keys: Cached<Vec<Jwk>>,
}

impl Discovery {
    /// Build it with the registry's default TTLs.
    #[must_use]
    pub fn new(transport: Arc<dyn OidcTransport>) -> Self {
        Self::with_ttls(transport, METADATA_TTL_MS, JWKS_TTL_MS)
    }

    /// Build it with explicit TTLs, for an operator setting or a test.
    #[must_use]
    pub fn with_ttls(transport: Arc<dyn OidcTransport>, metadata_ttl_ms: i64, jwks_ttl_ms: i64) -> Self {
        Self {
            transport,
            metadata_ttl_ms,
            jwks_ttl_ms,
            metadata: Mutex::new(None),
            keys: Mutex::new(None),
        }
    }

    /// The discovery document, fetched if the cache is cold or stale.
    pub async fn metadata(
        &self,
        config: &OidcConfig,
        now_ms: i64,
    ) -> Result<Metadata, OidcError> {
        {
            let cached = self.metadata.lock().unwrap_or_else(|p| p.into_inner());
            if let Some((value, at)) = cached.as_ref() {
                if now_ms.saturating_sub(*at) < self.metadata_ttl_ms {
                    return Ok(value.clone());
                }
            }
        }
        let url = format!("{}/.well-known/openid-configuration", config.issuer);
        let document = self.transport.get_json(&url).await?;
        let metadata = Metadata::from_json(&document)?;
        // A document that points elsewhere would let the endpoints be redirected while
        // `iss` validation still used the configured string.
        if !metadata.issuer.is_empty() && metadata.issuer != config.issuer.trim_end_matches('/') {
            return Err(OidcError::IssuerMismatch);
        }
        let mut cached = self.metadata.lock().unwrap_or_else(|p| p.into_inner());
        *cached = Some((metadata.clone(), now_ms));
        Ok(metadata)
    }

    /// The key set, refetched when stale or when it does not hold `kid`.
    pub async fn keys(
        &self,
        config: &OidcConfig,
        kid: Option<&str>,
        now_ms: i64,
    ) -> Result<Vec<Jwk>, OidcError> {
        {
            let cached = self.keys.lock().unwrap_or_else(|p| p.into_inner());
            if let Some((keys, at)) = cached.as_ref() {
                let fresh = now_ms.saturating_sub(*at) < self.jwks_ttl_ms;
                let holds_kid = kid.is_none() || keys.iter().any(|key| key.kid.as_deref() == kid);
                if fresh && holds_kid {
                    return Ok(keys.clone());
                }
            }
        }
        let metadata = self.metadata(config, now_ms).await?;
        let document = self.transport.get_json(&metadata.jwks_uri).await?;
        let keys = parse_jwks(&document);
        let mut cached = self.keys.lock().unwrap_or_else(|p| p.into_inner());
        *cached = Some((keys.clone(), now_ms));
        Ok(keys)
    }

    /// Drop both caches, for a test or an operator-triggered refresh.
    pub fn clear(&self) {
        *self.metadata.lock().unwrap_or_else(|p| p.into_inner()) = None;
        *self.keys.lock().unwrap_or_else(|p| p.into_inner()) = None;
    }

    /// The transport, so the flow can exchange a code without a second copy.
    #[must_use]
    pub fn transport(&self) -> Arc<dyn OidcTransport> {
        Arc::clone(&self.transport)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::oidc::test_support::{config, rsa_jwks};
    use crate::test_support::block_on;
    use serde_json::json;
    use std::sync::atomic::{AtomicUsize, Ordering};

    struct FakeTransport {
        metadata: Value,
        jwks: Value,
        metadata_calls: AtomicUsize,
        jwks_calls: AtomicUsize,
    }

    impl FakeTransport {
        fn new(metadata: Value, jwks: Value) -> Arc<Self> {
            Arc::new(Self {
                metadata,
                jwks,
                metadata_calls: AtomicUsize::new(0),
                jwks_calls: AtomicUsize::new(0),
            })
        }
    }

    impl OidcTransport for FakeTransport {
        fn get_json<'a>(&'a self, url: &'a str) -> BoxFuture<'a, Result<Value, OidcError>> {
            Box::pin(async move {
                if url.ends_with(".well-known/openid-configuration") {
                    self.metadata_calls.fetch_add(1, Ordering::SeqCst);
                    Ok(self.metadata.clone())
                } else {
                    self.jwks_calls.fetch_add(1, Ordering::SeqCst);
                    Ok(self.jwks.clone())
                }
            })
        }

        fn post_form<'a>(
            &'a self,
            _url: &'a str,
            _form: &'a str,
            _basic_auth: Option<(&'a str, &'a str)>,
        ) -> BoxFuture<'a, Result<Value, OidcError>> {
            Box::pin(async { Err(OidcError::Transport) })
        }
    }

    fn document(issuer: &str) -> Value {
        json!({
            "issuer": issuer,
            "authorization_endpoint": "https://idp.test/authorize",
            "token_endpoint": "https://idp.test/token",
            "jwks_uri": "https://idp.test/jwks",
            "id_token_signing_alg_values_supported": ["RS256", "ES256"],
        })
    }

    /// The metadata is cached until its TTL, and the document is only usable when its
    /// issuer is the configured one.
    #[test]
    fn the_metadata_is_cached_and_its_issuer_must_match_the_configuration() {
        let config = config();
        let transport = FakeTransport::new(document("https://idp.test"), rsa_jwks("rsa-1"));
        let discovery = Discovery::with_ttls(transport.clone(), METADATA_TTL_MS, JWKS_TTL_MS);

        let first = block_on(discovery.metadata(&config, 1_000)).expect("metadata");
        assert_eq!(first.token_endpoint, "https://idp.test/token");
        assert_eq!(first.signing_algorithms, vec!["RS256", "ES256"]);
        let _ = block_on(discovery.metadata(&config, 2_000)).expect("cached");
        assert_eq!(transport.metadata_calls.load(Ordering::SeqCst), 1, "cached");

        // Past the TTL it is fetched again.
        let later = 1_000 + METADATA_TTL_MS + 1;
        let _ = block_on(discovery.metadata(&config, later)).expect("refetched");
        assert_eq!(transport.metadata_calls.load(Ordering::SeqCst), 2);

        // A document naming another issuer is refused outright.
        let wrong = FakeTransport::new(document("https://evil.test"), rsa_jwks("rsa-1"));
        let discovery = Discovery::new(wrong);
        assert_eq!(
            block_on(discovery.metadata(&config, 0)).expect_err("issuer mismatch"),
            OidcError::IssuerMismatch
        );

        // A document missing an endpoint says which one.
        let incomplete = FakeTransport::new(json!({ "issuer": "https://idp.test" }), rsa_jwks("rsa-1"));
        let discovery = Discovery::new(incomplete);
        assert_eq!(
            block_on(discovery.metadata(&config, 0)).expect_err("no endpoints"),
            OidcError::BadMetadata("authorization_endpoint")
        );
    }

    /// A `kid` the cached key set does not hold forces a refetch; a `kid` it does hold
    /// serves the cache. Without the refetch a provider's rotation is a window of
    /// rejected logins.
    #[test]
    fn an_unknown_kid_refetches_the_key_set() {
        let config = config();
        let transport = FakeTransport::new(document("https://idp.test"), rsa_jwks("rsa-1"));
        let discovery = Discovery::with_ttls(transport.clone(), METADATA_TTL_MS, JWKS_TTL_MS);

        let keys = block_on(discovery.keys(&config, Some("rsa-1"), 0)).expect("keys");
        assert_eq!(keys.len(), 1);
        assert_eq!(transport.jwks_calls.load(Ordering::SeqCst), 1);

        let _ = block_on(discovery.keys(&config, Some("rsa-1"), 10)).expect("cached");
        assert_eq!(transport.jwks_calls.load(Ordering::SeqCst), 1, "a known kid is cached");

        let _ = block_on(discovery.keys(&config, Some("rsa-2"), 20)).expect("refetched");
        assert_eq!(
            transport.jwks_calls.load(Ordering::SeqCst),
            2,
            "an unknown kid must not wait for the TTL"
        );

        // No kid at all is satisfied by whatever is cached.
        let _ = block_on(discovery.keys(&config, None, 30)).expect("cached");
        assert_eq!(transport.jwks_calls.load(Ordering::SeqCst), 2);
    }
}
