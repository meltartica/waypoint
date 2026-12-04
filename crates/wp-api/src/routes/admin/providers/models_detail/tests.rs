//! The card payload: what the page reads off each model.
//!
//! The page's `ModelDetail` interface is the contract, and a field that is missing does not
//! error — the card simply renders without a name, a context window or a price. So the names
//! and the fallbacks are pinned here rather than discovered in a browser.

use super::*;
use serde_json::json;
use std::collections::BTreeSet;

fn priced(billing: &str, model: &str, name: &str) -> PriceRow {
    PriceRow::priced(billing, model, name, 2.5, 10.0)
        .with_cache_prices(1.25, 0.5)
        .with_config(json!({"limit": {"context": 128000, "output": 16384}, "family": "gpt"}))
}

fn ids(values: &[&str]) -> Vec<String> {
    values.iter().map(|value| (*value).to_owned()).collect()
}

/// A known model carries the name, both limit spellings, and both price objects.
#[test]
fn a_known_model_carries_its_metadata() {
    let prices = vec![priced("openai", "gpt-4o", "GPT-4o")];
    let details = details(&ids(&["gpt-4o"]), &prices, "openai", &BTreeSet::new());
    assert_eq!(details.len(), 1);
    let card = &details[0];
    assert_eq!(card["id"], "gpt-4o");
    assert_eq!(card["name"], "GPT-4o");
    assert_eq!(card["limit"]["context"], 128000);
    assert_eq!(card["limit"]["output"], 16384);
    assert_eq!(card["context_length"], 128000);
    assert_eq!(card["max_output_tokens"], 16384);
    assert_eq!(card["pricing"]["prompt"], "2.5");
    assert_eq!(card["pricing"]["completion"], "10");
    assert_eq!(card["pricing"]["cache_read"], "1.25");
    assert_eq!(card["pricing"]["cache_write"], "0.5");
    assert_eq!(card["enabled"], true);
}

/// The lookup goes through the **billing** id, so a Codex model is found among the `openai`
/// price rows. Looking it up as `codex` would find nothing and blank every Codex card.
#[test]
fn the_lookup_uses_the_billing_id_not_the_gateway_id() {
    let prices = vec![priced("openai", "gpt-5", "GPT-5")];
    let as_openai = details(&ids(&["gpt-5"]), &prices, "openai", &BTreeSet::new());
    assert_eq!(as_openai.len(), 1);
    // And the same row is invisible under a billing id that does not hold it.
    assert!(details(&ids(&["gpt-5"]), &prices, "mistral", &BTreeSet::new()).is_empty());
}

/// A disable marker keeps the row and turns its switch off. Dropping it would take the
/// switch with it, and the model could never be turned back on from this page.
#[test]
fn a_disabled_model_is_still_listed_with_its_switch_off() {
    let prices = vec![priced("openai", "o3", "o3")];
    let mut disabled = BTreeSet::new();
    disabled.insert("o3".to_owned());
    let details = details(&ids(&["o3"]), &prices, "openai", &disabled);
    assert_eq!(details.len(), 1);
    assert_eq!(details[0]["enabled"], false);
    assert_eq!(details[0]["name"], "o3", "the name survives so the card has a title");
}

/// An id with no price row is dropped: nothing can be shown or priced for it, so a card would
/// be a placeholder. `saved` is what tells the page it has a synced list at all.
#[test]
fn an_id_with_no_price_row_is_not_a_card() {
    let prices = vec![priced("openai", "gpt-4o", "GPT-4o")];
    let details = details(&ids(&["gpt-4o", "unpriced-id"]), &prices, "openai", &BTreeSet::new());
    assert_eq!(details.len(), 1);
    assert_eq!(details[0]["id"], "gpt-4o");
}

/// Cards are sorted by display name, and `data` follows that order, so the list and the cards
/// line up positionally.
#[test]
fn cards_are_sorted_by_display_name() {
    let prices = vec![
        priced("openai", "zz", "Aardvark"),
        priced("openai", "aa", "Zebra"),
        priced("openai", "mm", "Mule"),
    ];
    let details = details(&ids(&["zz", "aa", "mm"]), &prices, "openai", &BTreeSet::new());
    let names: Vec<&str> = details.iter().filter_map(|card| card["name"].as_str()).collect();
    assert_eq!(names, vec!["Aardvark", "Mule", "Zebra"]);
    assert_eq!(ids_of(&details), vec![json!("zz"), json!("mm"), json!("aa")]);
}

/// Capability flags appear only when the snapshot asserts them: `reasoning: false` would read
/// as "this model cannot reason" rather than "nothing is recorded".
#[test]
fn capability_flags_travel_only_when_asserted() {
    let plain = PriceRow::priced("openai", "a", "A", 1.0, 2.0);
    let rich = PriceRow::priced("openai", "b", "B", 1.0, 2.0).with_config(json!({
        "reasoning": true,
        "reasoning_options": [{"type": "effort"}],
        "modalities": {"input": ["text"], "output": ["text"]},
    }));
    let details = details(&ids(&["a", "b"]), &[plain, rich], "openai", &BTreeSet::new());
    let by_id = |id: &str| details.iter().find(|card| card["id"] == id).cloned().expect("a card");
    let plain = by_id("a");
    assert!(plain.get("reasoning").is_none(), "{plain}");
    assert!(plain.get("modalities").is_none(), "{plain}");
    let rich = by_id("b");
    assert_eq!(rich["reasoning"], true);
    assert_eq!(rich["reasoning_options"][0]["type"], "effort");
    assert_eq!(rich["modalities"]["input"][0], "text");
}

/// A snapshot row with no limits still produces a card, without an empty `limit` object.
#[test]
fn a_model_with_no_recorded_limits_has_no_limit_object() {
    let bare = PriceRow::priced("openai", "m", "M", 1.0, 2.0);
    let details = details(&ids(&["m"]), &[bare], "openai", &BTreeSet::new());
    assert!(details[0].get("limit").is_none(), "{:?}", details[0]);
    assert_eq!(details[0]["context_length"], Value::Null);
}
