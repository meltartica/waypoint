//! The `details` array behind `GET /providers/{provider}/models`.
//!
//! ## `data` is a list of ids; a card needs more than an id
//!
//! The page renders one card per model showing its display name, context window, output
//! limit and prices. An endpoint that answered `[{id, provider, enabled}]` objects left every
//! card without a name or a limit — the array was non-empty and the page looked broken. So the
//! response carries both: `data` stays `string[]` (the dashboard and QuickChat treat it as
//! ids) and `details` carries the metadata, keyed positionally by `id`.
//!
//! ## "The catalogue knows this model for this provider" means one thing
//!
//! A price row, joined through the billing id: `codex` is priced as `openai`, so a lookup on
//! the gateway provider id would find nothing and every Codex card would be blank. The id a
//! routing decision uses and the id a price is filed under are different questions, and
//! `wp_admin::pricing::price_provider` is the only place that answers the second.
//!
//! ## A disabled model is added back, deliberately
//!
//! The shared catalogue hides a disabled model, so a list built from it alone loses the row
//! the moment its switch is turned off, taking the switch with it. Ids with a disable marker
//! are therefore kept and marked `enabled: false`, with the price snapshot's name so the card
//! still has a title.

use std::collections::BTreeSet;

use serde_json::{json, Value};
use wp_admin::pricing::PriceRow;

/// One entry per synced id, sorted by display name, with `enabled` from the marker set.
///
/// An id no price row names is dropped: nothing can be shown for it, and a card with no name,
/// no limit and no price is a placeholder the operator cannot act on.
pub(super) fn details(
    ids: &[String],
    prices: &[PriceRow],
    billing: &str,
    disabled: &BTreeSet<String>,
) -> Vec<Value> {
    let mut rows: Vec<(String, Value)> = Vec::new();
    for id in ids {
        let Some(price) = prices
            .iter()
            .find(|row| row.billing == billing && row.model == *id)
        else {
            continue;
        };
        let name = price.display_name().unwrap_or(id);
        rows.push((name.to_owned(), detail_of(price, id, disabled.contains(id))));
    }
    rows.sort_by(|left, right| left.0.cmp(&right.0).then_with(|| left.1["id"].as_str().cmp(&right.1["id"].as_str())));
    rows.into_iter().map(|(_, row)| row).collect()
}

/// The ids of [`details`], in the same order.
pub(super) fn ids_of(details: &[Value]) -> Vec<Value> {
    details.iter().map(|row| row["id"].clone()).collect()
}

/// One card.
fn detail_of(price: &PriceRow, id: &str, disabled: bool) -> Value {
    let context = price.context_limit();
    let output = price.output_limit();
    let mut detail = json!({
        "id": id,
        "name": price.display_name().unwrap_or(id),
        // Both spellings: the page reads `limit.context` first and `context_length` second,
        // and a provider catalogue that fills only one of them is common.
        "context_length": context,
        "max_output_tokens": output,
        "pricing": {
            "prompt": price.input.to_string(),
            "completion": price.output.to_string(),
            "cache_read": price.cache_read.to_string(),
            "cache_write": price.cache_write.to_string(),
        },
        "enabled": !disabled,
    });
    if context.is_some() || output.is_some() {
        detail["limit"] = json!({"context": context, "output": output});
    }
    // Capability flags travel only when the snapshot asserts them: `reasoning: false` on the
    // wire would read as "this model cannot reason" rather than "nobody said".
    if price.config["reasoning"] == json!(true) {
        detail["reasoning"] = json!(true);
    }
    if price.config["reasoning_options"].is_array() {
        detail["reasoning_options"] = price.config["reasoning_options"].clone();
    }
    if price.config.get("modalities").is_some() {
        detail["modalities"] = price.config["modalities"].clone();
    }
    detail
}

#[cfg(test)]
mod tests;
