//! The model catalogue: what this gateway advertises and can route.
//!
//! Ported from `apps/api/src/services/model-catalog.ts`, with the cache and the
//! Redis invalidation removed (they belong to the wiring crate: a pure builder
//! cannot report on a cache it does not own).
//!
//! ## One builder, every surface
//!
//! Every protocol listing (OpenAI `/v1/models`, Anthropic, Gemini `/v1beta/models`,
//! Ollama `/api/tags`) and every dashboard picker reads this one function, so they
//! cannot drift apart. The source is the model lists synced onto the **active
//! accounts**, deduped per provider, filtered to ids the price snapshot can name —
//! an id with no price row cannot be priced or described, and an id with no display
//! name is a placeholder a person cannot identify.
//!
//! ## What is *not* here
//!
//! - **Aliases.** They appear on `/v1/models` as `owned_by: "waypoint"` and stay out
//!   of this catalogue, or they become routable models with no price. See
//!   [`aliases`].
//! - **Cache.** The built array is large (each entry carries the model's catalog
//!   config) and identical for every caller, so caching it is worth doing — but a
//!   cache is a mutable global, and a builder that owns one cannot be asserted on.
//!   The caller caches; this module answers.
//!
//! ## A model id is not unique across providers
//!
//! `(provider, id)` is the key everywhere, including [`ModelCatalog::find`], because
//! a lookup on the bare id reports a false result for the provider that is still
//! enabled (`AGENTS.md` §11 trap 4).

pub mod aliases;
pub mod build;
pub mod disabled;

pub use build::{build_model_catalog, filter_sync_models, CatalogInput};
pub use disabled::{provider_models, ProviderModel};

use wp_types::ProviderName;

/// The projection of an `accounts` row the catalogue needs.
///
/// Three fields, not the nineteen an [`wp_types::Account`] carries: the catalogue
/// reads which provider, which ids it claims, and whether it may be routed to. A
/// test that had to spell out a credential it never reads would be a test that
/// breaks whenever a provider gains a field.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AccountModelList {
    /// Which provider this list belongs to.
    pub provider: ProviderName,
    /// The model ids the last sync wrote.
    pub models: Vec<String>,
    /// Whether the account may be routed to. An inactive account contributes
    /// nothing, which is the whole point of the flag.
    pub active: bool,
}

impl AccountModelList {
    /// An active account claiming `models`.
    pub fn new(provider: ProviderName, models: &[&str]) -> Self {
        Self {
            provider,
            models: models.iter().map(|id| (*id).to_owned()).collect(),
            active: true,
        }
    }

    /// The same account, inactive.
    pub fn inactive(mut self) -> Self {
        self.active = false;
        self
    }
}

/// One routable model, as every listing surface reads it.
#[derive(Debug, Clone, PartialEq)]
pub struct CatalogEntry {
    /// The exact string a caller sends back to an inference endpoint.
    pub id: String,
    /// The Waypoint provider serving it. Also exposed as `owned_by` on the wire.
    pub provider: ProviderName,
    /// Display name. Always present: an entry without one is filtered out.
    pub name: String,
    /// Seconds since the epoch, stamped once for the whole build so every entry in
    /// one response agrees.
    pub created: i64,
    /// USD per million input tokens.
    pub input: f64,
    /// USD per million output tokens.
    pub output: f64,
    /// USD per million cache-read tokens.
    pub cache_read: f64,
    /// USD per million cache-write tokens.
    pub cache_write: f64,
    /// `limit.context` from the catalog config, when it was a real JSON number.
    pub context_limit: Option<u64>,
    /// `limit.output` from the catalog config.
    pub output_limit: Option<u64>,
    /// `description` from the catalog config.
    pub description: Option<String>,
    /// `family` from the catalog config.
    pub family: Option<String>,
}

impl CatalogEntry {
    /// The provider id in the spelling the OpenAI listing calls `owned_by`.
    pub fn owned_by(&self) -> &'static str {
        self.provider.as_str()
    }
}

/// A built catalogue.
///
/// A wrapper rather than a bare `Vec` so the pair-keyed lookup exists in one place
/// instead of being re-implemented (and re-broken) at each surface.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct ModelCatalog {
    entries: Vec<CatalogEntry>,
}

impl ModelCatalog {
    /// Wrap a built entry list.
    pub fn new(entries: Vec<CatalogEntry>) -> Self {
        Self { entries }
    }

    /// Every entry, in `(provider, id)` order.
    pub fn entries(&self) -> &[CatalogEntry] {
        &self.entries
    }

    /// How many models are advertised.
    pub fn len(&self) -> usize {
        self.entries.len()
    }

    /// True when nothing is priceable and named — which a fresh database is.
    pub fn is_empty(&self) -> bool {
        self.entries.is_empty()
    }

    /// Every advertised id, for the alias shadow check and for tests.
    pub fn ids(&self) -> Vec<&str> {
        self.entries.iter().map(|entry| entry.id.as_str()).collect()
    }

    /// One entry, by the pair. Never by the bare id.
    pub fn find(&self, provider: ProviderName, id: &str) -> Option<&CatalogEntry> {
        self.entries
            .iter()
            .find(|entry| entry.provider == provider && entry.id == id)
    }

    /// The ids one provider advertises.
    pub fn provider_ids(&self, provider: ProviderName) -> Vec<&str> {
        self.entries
            .iter()
            .filter(|entry| entry.provider == provider)
            .map(|entry| entry.id.as_str())
            .collect()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn entry(provider: ProviderName, id: &str, name: &str) -> CatalogEntry {
        CatalogEntry {
            id: id.to_owned(),
            provider,
            name: name.to_owned(),
            created: 0,
            input: 1.0,
            output: 2.0,
            cache_read: 0.0,
            cache_write: 0.0,
            context_limit: None,
            output_limit: None,
            description: None,
            family: None,
        }
    }

    /// A model id is not unique across providers, so every lookup is keyed on the
    /// pair. A bare-id lookup would report "model is missing" for the provider that
    /// still has it.
    #[test]
    fn a_lookup_is_keyed_on_the_provider_and_the_model() {
        let catalog = ModelCatalog::new(vec![
            entry(ProviderName::Openai, "gpt-4o", "GPT-4o"),
            entry(ProviderName::GithubCopilot, "gpt-4o", "GPT-4o (Copilot)"),
        ]);
        assert_eq!(
            catalog.find(ProviderName::Openai, "gpt-4o").map(|e| e.name.as_str()),
            Some("GPT-4o")
        );
        assert_eq!(
            catalog
                .find(ProviderName::GithubCopilot, "gpt-4o")
                .map(|e| e.name.as_str()),
            Some("GPT-4o (Copilot)")
        );
        assert!(catalog.find(ProviderName::Codex, "gpt-4o").is_none());
        assert_eq!(catalog.provider_ids(ProviderName::Openai), vec!["gpt-4o"]);
        assert_eq!(catalog.ids(), vec!["gpt-4o", "gpt-4o"]);
        assert!(!catalog.is_empty());
    }
}
