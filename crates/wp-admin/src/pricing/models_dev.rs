//! Parsing the models.dev payload into price rows.
//!
//! Ported from `syncPrices` in `apps/api/src/services/pricing.ts`. The network call
//! is not here: [`super::sync`] owns the refresh policy and takes a
//! [`super::sync::CatalogSource`], so this module is a pure function over the JSON
//! that came back and every test below runs offline.
//!
//! ## What is skipped, and what is emphatically not
//!
//! An entry is skipped only when `cost`, `cost.input` or `cost.output` is
//! **absent**. A `0` passes. Skipping zero-cost entries made free models
//! unnameable, and unnameable means unroutable (`AGENTS.md` §11 trap 9) — the model
//! exists upstream, the provider will serve it, and the gateway cannot even list it.
//!
//! ## Two providers, one billing id
//!
//! `openai` and `codex` both bill as `openai`, and price rows are keyed
//! `(billing id, model)`. Emitting per provider would upsert the same rows twice, so
//! rows are deduped on that key while both providers still appear in the coverage
//! report — the second mapping is skipped, not silently dropped.

use std::collections::BTreeSet;

use serde_json::Value;
use wp_types::ProviderName;

use super::{billing_provider, PriceRow, PriceSource};

/// How much of the payload one Waypoint provider resolved.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Coverage {
    /// The adapter id.
    pub provider: ProviderName,
    /// The models.dev id it bills as, when it has one.
    pub billing: Option<&'static str>,
    /// Models counted for it, including ones another provider had already emitted.
    pub models: usize,
}

/// What one parse produced.
#[derive(Debug, Clone, Default)]
pub struct ParsedCatalog {
    /// The rows to upsert. One instant should be stamped on all of them.
    pub rows: Vec<PriceRow>,
    /// Per-provider coverage, for the sync report.
    pub coverage: Vec<Coverage>,
    /// Entries seen, including skipped ones.
    pub fetched_models: usize,
    /// Entries skipped because models.dev omitted their cost.
    pub skipped_unpriced: usize,
}

/// Parse the models.dev payload.
///
/// Deterministic: rows come out in `(billing id, model)` order, so a diff of two
/// syncs is readable and a test can assert on the whole vector.
pub fn parse_catalog(catalog: &Value) -> ParsedCatalog {
    let mut parsed = ParsedCatalog::default();
    let mut emitted: BTreeSet<(String, String)> = BTreeSet::new();

    for provider in ProviderName::ALL {
        let Some(billing) = billing_provider(provider) else {
            // A provider with no catalog entry: visible in the report, never priced.
            parsed.coverage.push(Coverage {
                provider,
                billing: None,
                models: 0,
            });
            continue;
        };
        let models = catalog
            .get(billing)
            .and_then(|entry| entry.get("models"))
            .and_then(Value::as_object);
        let Some(models) = models else {
            // Catalog drift: the mapped provider id disappeared.
            parsed.coverage.push(Coverage {
                provider,
                billing: Some(billing),
                models: 0,
            });
            continue;
        };

        let mut count = 0_usize;
        for (model, entry) in models {
            parsed.fetched_models += 1;
            let cost = entry.get("cost");
            let input = cost.and_then(|value| value.get("input")).and_then(Value::as_f64);
            let output = cost
                .and_then(|value| value.get("output"))
                .and_then(Value::as_f64);
            let (Some(input), Some(output)) = (input, output) else {
                // Only an ABSENT cost is skipped. `0` is a price.
                parsed.skipped_unpriced += 1;
                continue;
            };
            if !emitted.insert((billing.to_owned(), model.clone())) {
                count += 1;
                continue;
            }
            parsed.rows.push(PriceRow {
                billing: billing.to_owned(),
                model: model.clone(),
                name: entry
                    .get("name")
                    .and_then(Value::as_str)
                    .map(str::to_owned),
                input,
                output,
                cache_read: cost
                    .and_then(|value| value.get("cache_read"))
                    .and_then(Value::as_f64)
                    .unwrap_or(0.0),
                cache_write: cost
                    .and_then(|value| value.get("cache_write"))
                    .and_then(Value::as_f64)
                    .unwrap_or(0.0),
                // The whole entry is kept, so `limit`, `description`, `family` and
                // `modalities` reach the catalogue without a column each.
                config: entry.clone(),
                source: PriceSource::ModelsDev,
            });
            count += 1;
        }
        parsed.coverage.push(Coverage {
            provider,
            billing: Some(billing),
            models: count,
        });
    }

    parsed.rows.sort_by(|a, b| a.key().cmp(&b.key()));
    parsed
}

/// Every model id models.dev lists for one Waypoint provider.
///
/// The payload is `{billing id: {models: {model id: entry}}}`. This answers "what may be
/// routed", not "what exists": an entry without a numeric `cost.input` and `cost.output` is
/// left out, because it cannot become a price row and the sync would therefore drop it
/// anyway (see the module note on skipped entries). Listing it would produce a model the
/// operator can see on models.dev and never on this gateway, with a reason that sends them
/// to a refresh that changes nothing.
///
/// Sorted, so two calls over the same payload are the same vector and a diff is readable.
pub fn catalogue_ids(catalog: &Value, provider: ProviderName) -> Vec<String> {
    let Some(billing) = billing_provider(provider) else {
        // No models.dev entry: the surface has no catalogue at all (`deepseek_web`).
        return Vec::new();
    };
    let models = catalog
        .get(billing)
        .and_then(|entry| entry.get("models"))
        .and_then(Value::as_object);
    let Some(models) = models else {
        return Vec::new();
    };
    let priced = |entry: &Value| {
        let cost = entry.get("cost");
        ["input", "output"].iter().all(|field| {
            cost.and_then(|value| value.get(field))
                .and_then(Value::as_f64)
                .is_some()
        })
    };
    let mut ids: Vec<String> = models
        .iter()
        .filter(|(_, entry)| priced(entry))
        .map(|(id, _)| id.clone())
        .collect();
    ids.sort();
    ids
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn payload() -> Value {
        json!({
            "openai": {
                "models": {
                    "gpt-4o": {
                        "name": "GPT-4o",
                        "cost": { "input": 2.5, "output": 10.0, "cache_read": 1.25 },
                        "limit": { "context": 128000, "output": 16384 }
                    },
                    "space-bunny-free": {
                        "name": "Space Bunny (free)",
                        "cost": { "input": 0, "output": 0 }
                    },
                    "mystery": { "name": "Mystery" }
                }
            },
            "anthropic": {
                "models": {
                    "claude-sonnet-4-6": {
                        "name": "Claude Sonnet 4.6",
                        "cost": { "input": 3.0, "output": 15.0 }
                    }
                }
            }
        })
    }

    /// **The invariant.** A free model still gets a row: `syncPrices` skips only an
    /// absent `input`/`output`, so `0` passes. Skipping zero-cost entries makes free
    /// models unnameable, and unnameable means not routable.
    #[test]
    fn a_free_model_still_gets_a_price_row() {
        let parsed = parse_catalog(&payload());
        let free = parsed
            .rows
            .iter()
            .find(|row| row.model == "space-bunny-free")
            .expect("a 0/0 price is a price, not an absence");
        assert_eq!((free.input, free.output), (0.0, 0.0));
        assert_eq!(free.display_name(), Some("Space Bunny (free)"));
        // The one entry with no `cost` at all is the one that is skipped, and it is
        // counted rather than silently dropped. `openai` and `codex` walk the same
        // payload, so the count sees it twice — as the TypeScript report did.
        assert!(parsed.rows.iter().all(|row| row.model != "mystery"));
        assert_eq!(parsed.skipped_unpriced, 2);
    }

    /// The catalog config is kept whole, so the catalogue can lift limits and
    /// descriptions without a column per field, and cache prices default to zero
    /// instead of blocking the row.
    #[test]
    fn the_whole_catalog_entry_is_kept_on_the_row() {
        let parsed = parse_catalog(&payload());
        let gpt = parsed
            .rows
            .iter()
            .find(|row| row.model == "gpt-4o")
            .expect("priced");
        assert_eq!((gpt.input, gpt.output, gpt.cache_read, gpt.cache_write), (2.5, 10.0, 1.25, 0.0));
        assert_eq!(gpt.context_limit(), Some(128_000));
        assert_eq!(gpt.output_limit(), Some(16_384));
        assert_eq!(gpt.config_text("name").as_deref(), Some("GPT-4o"));
        let claude = parsed
            .rows
            .iter()
            .find(|row| row.billing == "anthropic")
            .expect("priced");
        assert_eq!((claude.cache_read, claude.cache_write), (0.0, 0.0));
    }

    /// Two Waypoint providers share one billing id, so the payload yields one row
    /// and both providers still appear in coverage. Emitting twice would upsert the
    /// same key twice and make the "upserted" count lie.
    #[test]
    fn two_providers_sharing_a_billing_id_emit_one_row() {
        let parsed = parse_catalog(&payload());
        let openai_rows = parsed
            .rows
            .iter()
            .filter(|row| row.billing == "openai")
            .count();
        assert_eq!(openai_rows, 2, "gpt-4o and the free model, once each");
        let codex = parsed
            .coverage
            .iter()
            .find(|entry| entry.provider == ProviderName::Codex)
            .expect("codex is covered");
        assert_eq!(codex.billing, Some("openai"));
        assert_eq!(codex.models, 2, "the second mapping counts, it just does not re-emit");
        let web = parsed
            .coverage
            .iter()
            .find(|entry| entry.provider == ProviderName::DeepseekWeb)
            .expect("covered");
        assert_eq!(web.billing, None);
        assert_eq!(parsed.fetched_models, 7, "every entry seen before the dedupe");
    }

    /// The list a sync may write is exactly the set of rows the price snapshot can name,
    /// so a free model is in it and an entry models.dev left unpriced is not.
    #[test]
    fn the_catalogue_list_is_the_priced_ids_and_nothing_else() {
        let ids = catalogue_ids(&payload(), ProviderName::Openai);
        assert_eq!(ids, vec!["gpt-4o", "space-bunny-free"], "sorted, no `mystery`");
        // Codex bills as openai, so it reads the same block: the mapping decides, not the name.
        assert_eq!(catalogue_ids(&payload(), ProviderName::Codex), ids);
        assert_eq!(
            catalogue_ids(&payload(), ProviderName::Anthropic),
            vec!["claude-sonnet-4-6"]
        );
    }

    /// Two ways to have nothing: no models.dev id at all, and an id the payload lost.
    #[test]
    fn a_provider_the_payload_does_not_cover_lists_nothing() {
        assert!(catalogue_ids(&payload(), ProviderName::DeepseekWeb).is_empty());
        assert!(catalogue_ids(&payload(), ProviderName::Groq).is_empty());
        assert!(catalogue_ids(&json!({}), ProviderName::Openai).is_empty());
    }
}
