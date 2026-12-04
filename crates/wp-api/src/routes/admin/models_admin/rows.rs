//! The Models page's rows: the catalogue, then the rows it deliberately dropped.
//!
//! ## Every field the table renders, or the table renders a hole
//!
//! The projection is written out field by field rather than serialising
//! [`wp_admin::catalog::CatalogEntry`], because the two are not the same shape. The entry
//! carries four numeric prices and two limits; the page additionally reads `reasoning`,
//! `toolCall`, `attachment` and `modalities` from the models.dev config, and `pricing` as
//! **strings** for the cell formatter. A field this file forgets is not a compile error on
//! either side: it arrives as `undefined` and the table prints nothing, which reads like a
//! model that has no capability rather than a projection that dropped one.
//!
//! ## The capability flags are read, never guessed
//!
//! `reasoning === true` on the stored config, so a config that does not carry the flag
//! answers `false` — "not advertised", which is what the TypeScript did and what the column
//! renders. Deriving it from the provider's own capabilities would claim something the
//! catalogue does not say.
//!
//! ## Prices come from the snapshot, joined on the billing id
//!
//! A price row is filed under the **models.dev** provider id (`openai` for both `openai`
//! and `codex`), while the catalogue entry is owned by the gateway provider. The join
//! therefore goes through [`wp_admin::pricing::price_provider`], which is the one definition
//! of that mapping.

use std::collections::BTreeSet;

use serde_json::{json, Value};
use wp_admin::catalog::ModelCatalog;
use wp_admin::pricing::{price_provider, PriceRow};
use wp_db::models::account::AccountRow;
use wp_db::models::disabled_model::DisabledModelRow;
use wp_types::ProviderName;

/// The table's rows: the catalogue, then every disabled model the catalogue dropped.
pub(super) fn rows_json(
    catalog: &ModelCatalog,
    accounts: &[AccountRow],
    markers: &[DisabledModelRow],
    prices: &[PriceRow],
) -> Vec<Value> {
    let disabled: BTreeSet<(&str, &str)> = markers
        .iter()
        .map(|marker| (marker.provider.as_str(), marker.model.as_str()))
        .collect();

    let mut rows: Vec<Value> = catalog
        .entries()
        .iter()
        .map(|entry| {
            let price = price_of(prices, entry.provider, &entry.id);
            json!({
                "id": entry.id,
                "provider": entry.owned_by(),
                "name": entry.name,
                "family": entry.family,
                "description": entry.description,
                "reasoning": flag(price, "reasoning"),
                "toolCall": flag(price, "tool_call"),
                "attachment": flag(price, "attachment"),
                "modalities": modalities(price),
                "contextWindow": entry.context_limit,
                "maxOutputTokens": entry.output_limit,
                "cost": cost_of(price),
                "pricing": pricing_of(price),
                "enabled": !disabled.contains(&(entry.owned_by(), entry.id.as_str())),
            })
        })
        .collect();

    add_back(accounts, &disabled, &mut rows);
    sort_rows(&mut rows);
    rows
}

/// Add back what the catalogue filtered out: a disabled model is absent from it by
/// design, and its switch must still be reachable (`AGENTS.md` §11 trap 7).
///
/// The row carries **every** key with a null, not just the three it knows. A partial row
/// makes the table render `undefined` for its price cells, and "no price" and "no such
/// column" then look the same to whoever is reading it.
fn add_back(
    accounts: &[AccountRow],
    disabled: &BTreeSet<(&str, &str)>,
    rows: &mut Vec<Value>,
) {
    let mut present: BTreeSet<(String, String)> = rows
        .iter()
        .filter_map(|row| {
            Some((
                row.get("provider")?.as_str()?.to_owned(),
                row.get("id")?.as_str()?.to_owned(),
            ))
        })
        .collect();
    for account in accounts {
        for model in account.models.value().cloned().unwrap_or_default() {
            let key = (account.provider.clone(), model.clone());
            if !disabled.contains(&(account.provider.as_str(), model.as_str()))
                || present.contains(&key)
            {
                continue;
            }
            rows.push(json!({
                "id": model,
                "provider": account.provider,
                "name": model,
                "family": Value::Null,
                "description": Value::Null,
                "reasoning": false,
                "toolCall": false,
                "attachment": false,
                "modalities": Value::Null,
                "contextWindow": Value::Null,
                "maxOutputTokens": Value::Null,
                "cost": Value::Null,
                "pricing": Value::Null,
                "enabled": false,
            }));
            present.insert(key);
        }
    }
}

/// Name first, then provider, so two providers advertising the same display name stay in a
/// stable order rather than swapping places between refreshes.
fn sort_rows(rows: &mut [Value]) {
    rows.sort_by(|a, b| {
        let name = a["name"].as_str().unwrap_or_default();
        let other = b["name"].as_str().unwrap_or_default();
        name.cmp(other)
            .then_with(|| a["provider"].as_str().cmp(&b["provider"].as_str()))
    });
}

/// The price row for one catalogue entry, joined on the billing id.
fn price_of<'a>(prices: &'a [PriceRow], provider: ProviderName, id: &str) -> Option<&'a PriceRow> {
    let billing = price_provider(provider);
    prices
        .iter()
        .find(|price| price.billing == billing && price.model == id)
}

/// One boolean capability, read from the stored models.dev entry.
fn flag(price: Option<&PriceRow>, key: &str) -> bool {
    price
        .and_then(|price| price.config.get(key))
        .and_then(Value::as_bool)
        .unwrap_or(false)
}

/// The input/output shape the page prints, or null when nothing is priced.
fn modalities(price: Option<&PriceRow>) -> Value {
    price
        .and_then(|price| price.config.get("modalities"))
        .cloned()
        .unwrap_or(Value::Null)
}

/// USD per million tokens, as numbers.
fn cost_of(price: Option<&PriceRow>) -> Value {
    match price {
        Some(price) => json!({
            "input": price.input,
            "output": price.output,
            "cacheRead": price.cache_read,
            "cacheWrite": price.cache_write,
        }),
        None => Value::Null,
    }
}

/// The same four numbers as strings, which is the shape the pricing cell formats.
///
/// `f64::to_string` and JavaScript's `String(number)` agree on every value the snapshot
/// holds (a decimal that prints exactly, and `0` rather than `0.0`), so a column that read
/// `"2.5"` before the port still reads `"2.5"`.
fn pricing_of(price: Option<&PriceRow>) -> Value {
    match price {
        Some(price) => json!({
            "prompt": price.input.to_string(),
            "completion": price.output.to_string(),
            "cache_read": price.cache_read.to_string(),
            "cache_write": price.cache_write.to_string(),
        }),
        None => Value::Null,
    }
}

#[cfg(test)]
mod tests;
