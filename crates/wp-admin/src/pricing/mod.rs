//! Money: what a model costs, where the price snapshot comes from, and how a
//! request is billed.
//!
//! Ported from `apps/api/src/services/pricing.ts` and `prices-scheduler.ts`. All
//! catalog values are USD per **one million** tokens. Some models.dev entries carry
//! context-dependent tiers; only the base rate is stored, so a long-context call is
//! billed at the base rate. That is a known, deliberate simplification and the one
//! place this module knowingly under-charges.
//!
//! ## `billing_provider` is MANY-TO-ONE, and it is a function
//!
//! `openai` and `codex` both bill as models.dev's `openai`. With Rust's type system
//! there is nothing to invert, so the mistake that produced the bug cannot be
//! written: [`billing_provider`] is a `match` returning one id per provider, and
//! [`billing_providers`] walks that same function to build the reverse relation as a
//! **list**. An inverted object kept whichever entry came last, so a lookup for an
//! OpenAI-priced model answered `codex` and silently hid the real OpenAI account —
//! a model served by the account that could serve it resolved to the one that could
//! not.
//!
//! ## A free model still has a price row
//!
//! `0` is a price, not a missing one. [`models_dev::parse_catalog`] skips an entry
//! only when `input` or `output` is **absent**; skipping a zero cost makes a free
//! model unnameable, and unnameable means unroutable (`AGENTS.md` §11 trap 9).

pub mod billing;
pub mod models_dev;
pub mod sync;

pub use billing::{compute_cost, Cost, UsageCounters};
pub use models_dev::{catalogue_ids, parse_catalog, Coverage, ParsedCatalog};
pub use sync::{refresh_if_stale, CatalogSource, Refresh};

use serde_json::Value;
use wp_db::models::price::ModelPriceRow;
use wp_types::ProviderName;

/// The models.dev billing id for a Waypoint provider.
///
/// A `match`, never a map, and many-to-one on purpose: `Openai` and `Codex` both
/// answer `Some("openai")`. `None` means the provider is not in the catalog, so its
/// requests are recorded as unpriced rather than guessed.
pub const fn billing_provider(provider: ProviderName) -> Option<&'static str> {
    match provider {
        ProviderName::Openai | ProviderName::Codex => Some("openai"),
        ProviderName::Anthropic => Some("anthropic"),
        ProviderName::Google => Some("google"),
        ProviderName::Mistral => Some("mistral"),
        ProviderName::Groq => Some("groq"),
        ProviderName::Deepseek => Some("deepseek"),
        ProviderName::GithubCopilot => Some("github-copilot"),
        ProviderName::XiaomiMimo => Some("xiaomi"),
        ProviderName::OpencodeZen => Some("opencode"),
        ProviderName::OpencodeGo => Some("opencode-go"),
        // The undocumented web API has no catalog entry at all.
        ProviderName::DeepseekWeb => None,
    }
}

/// Every Waypoint provider that bills through `billing_id`.
///
/// Derived by walking [`billing_provider`], so a new provider cannot be added
/// without appearing here. Returns an empty list for an unknown id rather than
/// echoing the input: a caller asking "who bills as `x`" must not be told "`x`".
pub fn billing_providers(billing_id: &str) -> Vec<ProviderName> {
    ProviderName::ALL
        .iter()
        .copied()
        .filter(|provider| billing_provider(*provider) == Some(billing_id))
        .collect()
}

/// The id a price row for `provider` is filed under.
///
/// Where [`billing_provider`] refuses a provider the catalog does not list, the
/// **catalogue** falls back to the provider's own id, exactly as
/// `PROVIDER_MAP[x] ?? x` did: a row written from a provider's own metadata
/// (`source: "provider"`) is filed under the adapter id, and a model with such a row
/// can still be named even though it can never be priced.
pub fn price_provider(provider: ProviderName) -> &'static str {
    billing_provider(provider).unwrap_or_else(|| provider.as_str())
}

/// One price row, as this crate reasons about it.
///
/// A view rather than [`ModelPriceRow`] because two of that struct's columns belong
/// to the database and to nobody here: `id` is minted by the writer and `synced_at`
/// is the snapshot's clock, while the catalogue and the sync both reason about the
/// `(provider, model)` pair and the money. [`PriceRow::from_stored`] is the one
/// bridge, so a change to the stored row cannot quietly change what this module
/// believes.
#[derive(Debug, Clone, PartialEq)]
pub struct PriceRow {
    /// The models.dev provider id this row is filed under — the billing key.
    pub billing: String,
    /// The model id.
    pub model: String,
    /// Display name, when the catalog has one. A row with no name cannot be listed.
    pub name: Option<String>,
    /// USD per million input tokens.
    pub input: f64,
    /// USD per million output tokens.
    pub output: f64,
    /// USD per million cache-read tokens.
    pub cache_read: f64,
    /// USD per million cache-write tokens.
    pub cache_write: f64,
    /// The whole models.dev entry, so `limit`, `description` and `family` survive.
    pub config: Value,
    /// Where the row came from. A prune must skip everything but `ModelsDev`.
    pub source: PriceSource,
}

impl PriceRow {
    /// A row with a name and base prices, and no cache prices.
    pub fn priced(billing: &str, model: &str, name: &str, input: f64, output: f64) -> Self {
        Self {
            billing: billing.to_owned(),
            model: model.to_owned(),
            name: Some(name.to_owned()),
            input,
            output,
            cache_read: 0.0,
            cache_write: 0.0,
            config: Value::Null,
            source: PriceSource::ModelsDev,
        }
    }

    /// The same row with cache prices attached.
    pub fn with_cache_prices(mut self, cache_read: f64, cache_write: f64) -> Self {
        self.cache_read = cache_read;
        self.cache_write = cache_write;
        self
    }

    /// The same row with a catalog config object attached.
    pub fn with_config(mut self, config: Value) -> Self {
        self.config = config;
        self
    }

    /// The pair this row is unique on, as the catalogue indexes it.
    pub fn key(&self) -> (&str, &str) {
        (self.billing.as_str(), self.model.as_str())
    }

    /// The display name, trimmed, when it has one.
    ///
    /// An id with no display name is a placeholder: it cannot be shown to a person
    /// and pricing it would advertise a model nobody can identify.
    pub fn display_name(&self) -> Option<&str> {
        self.name
            .as_deref()
            .map(str::trim)
            .filter(|name| !name.is_empty())
    }

    /// `limit.context` from the catalog config, when it is a real JSON number.
    pub fn context_limit(&self) -> Option<u64> {
        self.config
            .get("limit")
            .and_then(|limit| limit.get("context"))
            .and_then(Value::as_u64)
    }

    /// `limit.output` from the catalog config, when it is a real JSON number.
    pub fn output_limit(&self) -> Option<u64> {
        self.config
            .get("limit")
            .and_then(|limit| limit.get("output"))
            .and_then(Value::as_u64)
    }

    /// A string field of the catalog config, when it is non-empty.
    pub fn config_text(&self, field: &str) -> Option<String> {
        self.config
            .get(field)
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|text| !text.is_empty())
            .map(str::to_owned)
    }

    /// Project a stored row into this view.
    ///
    /// The JSON column is flattened to `Value::Null` when it is absent or a JSON
    /// literal `null`: at this layer the difference between "never written" and
    /// "explicitly cleared" decides nothing, and the two states that *do* matter
    /// (a spend cap, a legal document list) are read by their own modules.
    pub fn from_stored(row: &ModelPriceRow) -> Self {
        Self {
            billing: row.provider.clone(),
            model: row.model.clone(),
            name: row.name.clone(),
            input: row.input,
            output: row.output,
            cache_read: row.cache_read,
            cache_write: row.cache_write,
            config: row.config.value().cloned().unwrap_or(Value::Null),
            source: PriceSource::parse(&row.source),
        }
    }
}

/// Where a price row came from.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PriceSource {
    /// A row from the models.dev snapshot.
    ModelsDev,
    /// A fallback row written from a provider's own metadata.
    Provider,
    /// A row named by an alias in the catalog.
    ModelsDevAlias,
}

impl PriceSource {
    /// The stored spelling.
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::ModelsDev => "models.dev",
            Self::Provider => "provider",
            Self::ModelsDevAlias => "models.dev:alias",
        }
    }

    /// Parse a stored spelling. Anything unrecognised is treated as a provider
    /// fallback, the conservative choice: a prune must not delete a row it cannot
    /// classify.
    pub fn parse(stored: &str) -> Self {
        match stored {
            "models.dev" => Self::ModelsDev,
            "models.dev:alias" => Self::ModelsDevAlias,
            _ => Self::Provider,
        }
    }
}

/// Resolve the price for a routed request.
///
/// Precedence: exact `billing id + model`, then the bare model id after the last
/// `/`, because catalog ids are inconsistently scoped (`claude-sonnet-4-6` for one
/// provider, `subconscious/glm-5.2` elsewhere). A provider with no billing id is
/// unpriced — never guessed.
pub fn price_for<'a>(
    rows: &'a [PriceRow],
    provider: ProviderName,
    model: &str,
) -> Option<&'a PriceRow> {
    let billing = billing_provider(provider)?;
    if let Some(exact) = rows
        .iter()
        .find(|row| row.billing == billing && row.model == model)
    {
        return Some(exact);
    }
    let bare = model.rsplit_once('/').map_or(model, |(_, tail)| tail);
    if bare == model {
        return None;
    }
    rows.iter()
        .find(|row| row.billing == billing && row.model == bare)
}

#[cfg(test)]
mod tests;
