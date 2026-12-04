//! The ONE registration point.
//!
//! Ported from `packages/adapters/src/providers/index.ts`, and it is the whole point
//! of the spec: adding a provider is one module plus one line here. In TS the same
//! facts were spread over twelve places in three packages — the `ProviderName` union,
//! an adapter file, the barrel, the `registerAdapter` list, the `/providers`
//! catalogue, the model-discovery switch, `PROVIDER_MAP`, `NO_QUOTA_PROVIDERS` and
//! three `defaultEndpoints` tables in the web app.
//!
//! The line nobody remembered was the `registerAdapter` list, and its failure mode was
//! invisible: `ProviderRouter` skipped an unregistered provider with
//! `if (!adapter) continue`, so the only symptom was "All providers in fallback chain
//! exhausted" from a provider that looked configured. Driving both the specs and the
//! adapters from [`entries`] makes that impossible, and the test at the bottom of this
//! file asserts it for every variant.
//!
//! ## Order is user-visible
//!
//! `GET /providers` preserves this order, so new entries belong at the end unless
//! there is a reason to group them.

use std::collections::HashMap;
use std::sync::Arc;

use wp_types::ProviderName;

use crate::adapter::Adapter;
use crate::http::{Clock, ReqwestTransport, SystemClock, Transport};
use crate::oauth::{HttpOAuthClient, MemoryTokenStore, OAuthClient, TokenStore};
use crate::providers;
use crate::spec::{to_catalog_entry, ProviderCatalogEntry, ProviderSpec};

/// Environments a deployment may point a provider at.
///
/// Declared here rather than read from `process.env` inside an adapter, so a test can
/// set them and a mirrored or self-hosted base is reachable without a rebuild.
#[derive(Debug, Clone)]
pub struct EndpointOverrides {
    /// The ChatGPT backend (Codex's session path).
    pub codex_base: String,
    /// The `client_version` Codex requires as a query parameter.
    pub codex_client_version: String,
    /// The OpenAI platform API (Codex's API-key path).
    pub openai_base: String,
    /// The Copilot inference API.
    pub copilot_base: String,
}

impl Default for EndpointOverrides {
    fn default() -> Self {
        Self {
            codex_base: crate::providers::codex::DEFAULT_ENDPOINT.to_owned(),
            codex_client_version: crate::headers::CODEX_CLIENT_VERSION.to_owned(),
            openai_base: crate::providers::codex::PLATFORM_ENDPOINT.to_owned(),
            copilot_base: "https://api.githubcopilot.com".to_owned(),
        }
    }
}

/// Everything an adapter needs that is not the request.
///
/// One struct rather than six parameters per constructor, and the only reason a test
/// can build the whole registry against a fake transport.
#[derive(Clone)]
pub struct Env {
    /// The only place bytes reach the network.
    pub http: Arc<dyn Transport>,
    /// The only place a credential is exchanged.
    pub oauth: Arc<dyn OAuthClient>,
    /// Where a minted short-lived token is cached.
    pub tokens: Arc<dyn TokenStore>,
    /// Time, so latency and expiry are testable without sleeping.
    pub clock: Arc<dyn Clock>,
    /// Environment-supplied bases.
    pub endpoints: EndpointOverrides,
}

impl Env {
    /// A production environment over `http`.
    pub fn new(http: Arc<dyn Transport>) -> Self {
        Self {
            oauth: Arc::new(HttpOAuthClient::new(http.clone())),
            http,
            tokens: Arc::new(MemoryTokenStore::new()),
            clock: Arc::new(SystemClock),
            endpoints: EndpointOverrides::default(),
        }
    }

    /// A production environment with a `reqwest` client.
    pub fn production() -> Self {
        Self::new(Arc::new(ReqwestTransport::new()))
    }

    /// A token store that never caches, which is the TS behaviour exactly.
    pub fn without_token_cache(mut self) -> Self {
        self.tokens = Arc::new(crate::oauth::NoTokenStore);
        self
    }
}

/// One provider: its spec and the adapter built from [`Env`].
pub struct ProviderEntry {
    /// What the rest of the gateway reads.
    pub spec: ProviderSpec,
    /// What actually talks to the provider.
    pub adapter: Arc<dyn Adapter>,
}

impl ProviderEntry {
    /// Build one.
    pub fn new(spec: ProviderSpec, adapter: Box<dyn Adapter>) -> Self {
        Self {
            spec,
            adapter: Arc::from(adapter),
        }
    }
}

/// Every provider the gateway can route, in dashboard order.
///
/// This is the one list. Adding a provider is one module plus one line here.
pub fn entries(env: &Env) -> Vec<ProviderEntry> {
    vec![
        ProviderEntry::new(providers::openai::spec(), providers::openai::adapter(env)),
        ProviderEntry::new(providers::anthropic::spec(), providers::anthropic::adapter(env)),
        ProviderEntry::new(providers::google::spec(), providers::google::adapter(env)),
        ProviderEntry::new(providers::groq::spec(), providers::groq::adapter(env)),
        ProviderEntry::new(providers::deepseek::spec(), providers::deepseek::adapter(env)),
        ProviderEntry::new(providers::mistral::spec(), providers::mistral::adapter(env)),
        ProviderEntry::new(
            providers::github_copilot::spec(),
            providers::github_copilot::adapter(env),
        ),
        ProviderEntry::new(providers::codex::spec(), providers::codex::adapter(env)),
        ProviderEntry::new(
            providers::xiaomi_mimo::spec(),
            providers::xiaomi_mimo::adapter(env),
        ),
        ProviderEntry::new(
            providers::opencode_zen::spec(),
            providers::opencode_zen::adapter(env),
        ),
        ProviderEntry::new(
            providers::opencode_go::spec(),
            providers::opencode_go::adapter(env),
        ),
        ProviderEntry::new(
            providers::deepseek_web::spec(),
            providers::deepseek_web::adapter(env),
        ),
    ]
}

/// The built registry: specs in dashboard order, adapters by id.
pub struct Registry {
    specs: Vec<ProviderSpec>,
    adapters: HashMap<ProviderName, Arc<dyn Adapter>>,
    env: Env,
}

impl Registry {
    /// Build every adapter once, at boot.
    pub fn build(env: Env) -> Self {
        let entries = entries(&env);
        let mut specs = Vec::with_capacity(entries.len());
        let mut adapters = HashMap::with_capacity(entries.len());
        for entry in entries {
            adapters.insert(entry.spec.id, entry.adapter);
            specs.push(entry.spec);
        }
        Self {
            specs,
            adapters,
            env,
        }
    }

    /// The spec for one provider.
    pub fn spec(&self, provider: ProviderName) -> Option<&ProviderSpec> {
        self.specs.iter().find(|spec| spec.id == provider)
    }

    /// Every spec, in dashboard order.
    pub fn specs(&self) -> &[ProviderSpec] {
        &self.specs
    }

    /// What `GET /providers` serves.
    pub fn catalogue(&self) -> Vec<ProviderCatalogEntry> {
        self.specs.iter().map(to_catalog_entry).collect()
    }

    /// The adapter for one provider.
    pub fn adapter(&self, provider: ProviderName) -> Option<Arc<dyn Adapter>> {
        self.adapters.get(&provider).cloned()
    }

    /// Every adapter, for [`crate::Router`].
    pub fn adapters(&self) -> &HashMap<ProviderName, Arc<dyn Adapter>> {
        &self.adapters
    }

    /// The environment the adapters were built from.
    pub fn env(&self) -> &Env {
        &self.env
    }
}

/// Build the registry. The crate's entry point.
pub fn build_registry(env: Env) -> Registry {
    Registry::build(env)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::providers::compat;

    /// A transport that fails loudly: constructing the registry must not touch the
    /// network, and nothing in this test module performs a request.
    struct Unused;

    impl Transport for Unused {
        fn send(
            &self,
            _request: crate::http::HttpRequest,
        ) -> crate::http::BoxFuture<'static, Result<crate::http::HttpResponse, crate::http::TransportError>>
        {
            Box::pin(async { Err(crate::http::TransportError::Other("no network".into())) })
        }
    }

    /// The invariant that the TS `registerAdapter` list kept breaking: every provider
    /// has a spec AND an adapter. An adapter that exists but is never registered makes
    /// the router skip the provider, and the only symptom is "all providers
    /// exhausted".
    #[test]
    fn every_provider_is_registered_with_a_spec_and_an_adapter() {
        let registry = build_registry(Env::new(Arc::new(Unused)));
        assert_eq!(registry.specs().len(), ProviderName::ALL.len());
        for provider in ProviderName::ALL {
            let spec = registry
                .spec(provider)
                .unwrap_or_else(|| panic!("{provider} has no spec"));
            assert_eq!(spec.id, provider);
            assert!(!spec.label.is_empty(), "{provider} has no label");
            let adapter = registry
                .adapter(provider)
                .unwrap_or_else(|| panic!("{provider} has no adapter"));
            // Trap 23: an id that drifted between the spec and the adapter is a
            // silently unregistered provider, not a type error.
            assert_eq!(adapter.name(), provider, "{provider} adapter disagrees");
        }
    }

    /// The catalogue carries what the dashboard needs and nothing that would let it
    /// infer a capability.
    #[test]
    fn the_catalogue_is_projected_from_the_specs() {
        let registry = build_registry(Env::new(Arc::new(Unused)));
        let catalogue = registry.catalogue();
        assert_eq!(catalogue[0].name, ProviderName::Openai);
        let codex = catalogue
            .iter()
            .find(|entry| entry.name == ProviderName::Codex)
            .expect("codex");
        assert_eq!(codex.models_url.as_deref(), Some("https://chatgpt.com/backend-api/codex/models"));
    }

    /// The one place the shared matcher must NOT apply: Codex's finish reason comes
    /// from its own `response.completed`, not from `choices[].finish_reason`.
    #[test]
    fn the_shared_finish_reason_is_still_openai_shaped() {
        assert_eq!(
            compat::finish_reason(Some("tool_calls")),
            wp_types::FinishReason::ToolCalls
        );
    }
}
