//! Building the catalogue, and filtering a provider sync — two different questions.
//!
//! Ported from `buildModelCatalogUncached` in `model-catalog.ts` plus the model-sync
//! filter.
//!
//! ## The circular filter, which is the bug this file exists to prevent
//!
//! The catalogue is assembled **from** `Account.models`. So a provider sync that
//! filtered the ids it just fetched through [`build_model_catalog`] was asking the
//! catalogue about a list the sync itself was about to write: with an empty stored
//! list every fetched id looked unnamed, the sync wrote an empty list, and the next
//! run read the emptiness it had just written. The account could never recover —
//! the symptom was "listed 35 models, but the catalog knows none of them" followed
//! by `Synced 0 models`, forever.
//!
//! Hence two functions with two sources:
//!
//! | function | reads | answers |
//! |---|---|---|
//! | [`build_model_catalog`] | accounts + prices + disable markers | what to advertise |
//! | [`filter_sync_models`] | **`ModelPrice` only** | what may be written back to an account |
//!
//! And [`filter_sync_models`] returns `None` when nothing matched, so a sync that
//! matched nothing leaves the working list alone instead of overwriting it with an
//! empty one.

use std::collections::{BTreeMap, BTreeSet};

use wp_db::models::disabled_model::DisabledModelRow;

use super::{AccountModelList, CatalogEntry, ModelCatalog};
use crate::pricing::{price_provider, PriceRow};
use wp_types::ProviderName;

/// Everything one build reads.
///
/// Rows as parameters, so a test states its whole input and no database is needed.
pub struct CatalogInput<'a> {
    /// Every account, active or not.
    pub accounts: &'a [AccountModelList],
    /// The price snapshot, as [`PriceRow`]s.
    pub prices: &'a [PriceRow],
    /// Disable markers. A marker hides an entry; it never deletes the account's claim.
    pub disabled: &'a [DisabledModelRow],
    /// Seconds since the epoch, stamped on every entry so one response agrees with
    /// itself.
    pub now_unix: i64,
}

/// Assemble the catalogue.
///
/// Order is `(provider, id)`, which makes two builds comparable and a test able to
/// assert on the whole list. Nothing here reads `Account.models` for validation — it
/// *is* the source — so this function can never filter the sync that feeds it.
pub fn build_model_catalog(input: CatalogInput<'_>) -> ModelCatalog {
    let disabled: BTreeSet<(&str, &str)> = input
        .disabled
        .iter()
        .map(|marker| (marker.provider.as_str(), marker.model.as_str()))
        .collect();

    // provider -> ids, deduped across every account of that provider.
    let mut claimed: BTreeMap<ProviderName, BTreeSet<String>> = BTreeMap::new();
    for account in input.accounts.iter().filter(|account| account.active) {
        let set = claimed.entry(account.provider).or_default();
        for model in &account.models {
            let id = model.trim();
            if !id.is_empty() {
                set.insert(id.to_owned());
            }
        }
    }

    // billing id -> model -> row. Nested rather than keyed on a `(&str, &str)` tuple
    // because a tuple key borrows the id from the loop below, and the borrow checker then
    // refuses to move that id into the entry it was just looked up for.
    let mut index: BTreeMap<&str, BTreeMap<&str, &PriceRow>> = BTreeMap::new();
    for row in input.prices {
        index
            .entry(row.billing.as_str())
            .or_default()
            .insert(row.model.as_str(), row);
    }

    let mut entries = Vec::new();
    for (provider, models) in claimed {
        let billing = price_provider(provider);
        for id in models {
            // The marker is keyed by the GATEWAY provider (what the dashboard shows),
            // not the models.dev id the price row is filed under.
            if disabled.contains(&(provider.as_str(), id.as_str())) {
                continue;
            }
            let Some(price) = index
                .get(billing)
                .and_then(|models| models.get(id.as_str()))
            else {
                // No price row means the id cannot be priced or described, so it
                // cannot be advertised. Trap 6: run a price sync before calling this
                // a code bug.
                continue;
            };
            let Some(name) = price.display_name() else {
                // A sync mirrors whatever the provider listed, placeholders included.
                // An id with no display name is not a model a person can choose.
                continue;
            };
            entries.push(CatalogEntry {
                id,
                provider,
                name: name.to_owned(),
                created: input.now_unix,
                input: price.input,
                output: price.output,
                cache_read: price.cache_read,
                cache_write: price.cache_write,
                context_limit: price.context_limit(),
                output_limit: price.output_limit(),
                description: price.config_text("description"),
                family: price.config_text("family"),
            });
        }
    }
    ModelCatalog::new(entries)
}

/// Which of the ids a provider just returned may be written back to its accounts.
///
/// Reads the **price snapshot** and nothing else. That is not an optimisation: the
/// catalogue is derived from the list this would be validating, so consulting it here
/// is circular and made an account's model list permanently empty.
///
/// `None` means **no id matched**, and the caller must then leave the stored list
/// exactly as it is. Writing the empty result is what made the emptiness permanent.
pub fn filter_sync_models(
    provider: ProviderName,
    fetched: &[String],
    prices: &[PriceRow],
) -> Option<Vec<String>> {
    let billing = price_provider(provider);
    let priced: BTreeSet<(&str, &str)> = prices.iter().map(|row| row.key()).collect();
    let mut kept: Vec<String> = Vec::new();
    for id in fetched {
        let id = id.trim();
        if id.is_empty() {
            continue;
        }
        if priced.contains(&(billing, id)) && !kept.iter().any(|known| known == id) {
            kept.push(id.to_owned());
        }
    }
    (!kept.is_empty()).then_some(kept)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::pricing::PriceRow;
    use chrono::NaiveDate;
    use serde_json::json;

    fn at(day: u32) -> chrono::NaiveDateTime {
        NaiveDate::from_ymd_opt(2026, 3, day)
            .expect("a real date")
            .and_hms_opt(0, 0, 0)
            .expect("a real time")
    }

    fn marker(provider: &str, model: &str) -> DisabledModelRow {
        DisabledModelRow {
            id: format!("{provider}:{model}"),
            provider: provider.to_owned(),
            model: model.to_owned(),
            created_at: at(1),
        }
    }

    fn prices() -> Vec<PriceRow> {
        vec![
            PriceRow::priced("openai", "gpt-4o", "GPT-4o", 2.5, 10.0)
                .with_config(json!({"limit": {"context": 128000, "output": 16384}, "family": "gpt"})),
            PriceRow::priced("openai", "gpt-4o-mini", "GPT-4o mini", 0.15, 0.6),
            PriceRow::priced("anthropic", "claude-sonnet-4-6", "Claude Sonnet 4.6", 3.0, 15.0),
        ]
    }

    /// **The invariant.** The catalogue is assembled FROM `Account.models`, so a
    /// provider sync must never be filtered through it: with an empty stored list
    /// every fetched id looked unnamed, the sync wrote an empty list, and the next
    /// run read the emptiness it had just written. The filter reads `ModelPrice`
    /// directly, and a sync that matches nothing writes nothing at all.
    #[test]
    fn a_provider_sync_is_never_filtered_through_the_catalogue() {
        let rows = prices();
        // The catalogue knows nothing: no account list has been synced yet.
        let catalog = build_model_catalog(CatalogInput {
            accounts: &[],
            prices: &rows,
            disabled: &[],
            now_unix: 0,
        });
        assert!(catalog.is_empty());

        // The filter still keeps the priced id, because it reads the price snapshot.
        let fetched = vec!["gpt-4o".to_owned(), "not-in-the-catalog".to_owned()];
        assert_eq!(
            filter_sync_models(ProviderName::Openai, &fetched, &rows),
            Some(vec!["gpt-4o".to_owned()])
        );

        // And a fresh install populates itself: one write is enough for the catalogue
        // to name the model on the next build, which is what the circular filter
        // prevented.
        let accounts = vec![AccountModelList::new(ProviderName::Openai, &["gpt-4o"])];
        let after = build_model_catalog(CatalogInput {
            accounts: &accounts,
            prices: &rows,
            disabled: &[],
            now_unix: 1_700_000_000,
        });
        assert_eq!(after.ids(), vec!["gpt-4o"]);

        // A sync that matches nothing must not overwrite a working list.
        let unmatched = vec!["brand-new-experiment".to_owned()];
        assert_eq!(filter_sync_models(ProviderName::Openai, &unmatched, &rows), None);
    }

    /// The build reads active accounts, priced ids and named ids, and stamps one
    /// `created` for the whole response.
    #[test]
    fn the_catalogue_is_composed_from_active_accounts_and_priced_named_models() {
        let rows = prices();
        let accounts = vec![
            AccountModelList::new(ProviderName::Openai, &["gpt-4o", "unpriced-id", " ", "gpt-4o"]),
            AccountModelList::new(ProviderName::Anthropic, &["claude-sonnet-4-6"]).inactive(),
        ];
        let catalog = build_model_catalog(CatalogInput {
            accounts: &accounts,
            prices: &rows,
            disabled: &[],
            now_unix: 1_700_000_000,
        });
        assert_eq!(catalog.ids(), vec!["gpt-4o"], "deduped, priced, named, active only");
        let entry = catalog.find(ProviderName::Openai, "gpt-4o").expect("built");
        assert_eq!(entry.name, "GPT-4o");
        assert_eq!(entry.created, 1_700_000_000);
        assert_eq!(entry.context_limit, Some(128_000));
        assert_eq!(entry.output_limit, Some(16_384));
        assert_eq!(entry.family.as_deref(), Some("gpt"));
        assert_eq!(entry.owned_by(), "openai");
    }

    /// A disabled id is hidden from the catalogue but the account's claim survives,
    /// so switching it back on is one write rather than another provider sync.
    #[test]
    fn a_disable_marker_hides_the_entry_without_touching_the_claim() {
        let rows = prices();
        let accounts = vec![AccountModelList::new(ProviderName::Openai, &["gpt-4o", "gpt-4o-mini"])];
        let disabled = vec![marker("openai", "gpt-4o")];
        let catalog = build_model_catalog(CatalogInput {
            accounts: &accounts,
            prices: &rows,
            disabled: &disabled,
            now_unix: 0,
        });
        assert_eq!(catalog.ids(), vec!["gpt-4o-mini"]);
        assert_eq!(
            accounts[0].models,
            vec!["gpt-4o".to_owned(), "gpt-4o-mini".to_owned()],
            "the marker is not a delete"
        );
    }

    /// The sync filter is keyed on the *billing* id, so a codex account syncs against
    /// the `openai` price rows it actually bills through.
    #[test]
    fn the_sync_filter_uses_the_billing_id() {
        let rows = prices();
        let fetched = vec!["gpt-4o".to_owned()];
        assert_eq!(
            filter_sync_models(ProviderName::Codex, &fetched, &rows),
            Some(vec!["gpt-4o".to_owned()])
        );
        assert_eq!(
            filter_sync_models(ProviderName::DeepseekWeb, &fetched, &rows),
            None,
            "a provider with no catalog entry can never match a price row"
        );
    }
}
