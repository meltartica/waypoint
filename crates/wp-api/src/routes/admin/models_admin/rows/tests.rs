//! The projection's own tests, against fixtures rather than a database.
//!
//! Both properties under test are invisible from a type: a field the projection forgot
//! arrives in the browser as `undefined` and the table silently prints a blank cell, and a
//! join that looks up the gateway provider instead of the billing id finds nothing and
//! reports every model as unpriced. Neither is a compile error, so each one gets a test.

use chrono::NaiveDateTime;
use serde_json::json;
use wp_admin::catalog::{build_model_catalog, AccountModelList, CatalogInput, ModelCatalog};
use wp_admin::pricing::PriceRow;
use wp_db::models::disabled_model::DisabledModelRow;
use wp_types::ProviderName;

use super::rows_json;

fn stamp() -> NaiveDateTime {
    NaiveDateTime::parse_from_str("2026-01-02 03:04:05", "%Y-%m-%d %H:%M:%S")
        .expect("a valid fixture instant")
}

/// A price row filed under the **billing** id, which is what the snapshot writes.
fn priced(billing: &str, model: &str, name: &str, config: serde_json::Value) -> PriceRow {
    PriceRow::priced(billing, model, name, 2.5, 10.0)
        .with_cache_prices(1.25, 0.0)
        .with_config(config)
}

fn catalog_of(provider: ProviderName, models: &[&str], prices: &[PriceRow]) -> ModelCatalog {
    let lists = [AccountModelList {
        provider,
        models: models.iter().map(|id| (*id).to_owned()).collect(),
        active: true,
    }];
    build_model_catalog(CatalogInput {
        accounts: &lists,
        prices,
        disabled: &[],
        now_unix: 1_800_000_000,
    })
}

#[test]
fn a_priced_model_carries_its_capabilities_and_both_price_shapes() {
    let prices = [priced(
        "openai",
        "gpt-4o",
        "GPT-4o",
        json!({ "reasoning": true, "tool_call": true, "modalities": { "input": ["text"] } }),
    )];
    let catalog = catalog_of(ProviderName::Openai, &["gpt-4o"], &prices);

    let rows = rows_json(&catalog, &[], &[], &prices);
    assert_eq!(rows.len(), 1, "the snapshot names exactly one model");
    let row = &rows[0];

    assert_eq!(row["provider"], "openai");
    assert_eq!(row["reasoning"], true, "read from the stored config");
    assert_eq!(row["toolCall"], true);
    assert_eq!(row["attachment"], false, "absent from the config is not advertised");
    assert_eq!(row["modalities"]["input"][0], "text");
    assert_eq!(row["cost"]["input"], 2.5);
    assert_eq!(row["cost"]["cacheRead"], 1.25);
    assert_eq!(row["pricing"]["prompt"], "2.5", "the cell formats a string");
    assert_eq!(row["pricing"]["completion"], "10");
    assert_eq!(row["enabled"], true);
}

#[test]
fn the_join_goes_through_the_billing_id_not_the_gateway_provider() {
    // `codex` bills as `openai`, so a row filed under `codex` would match nothing upstream
    // and every Codex model would be advertised without a price.
    let prices = [priced("openai", "gpt-5-codex", "GPT-5 Codex", json!({}))];
    let catalog = catalog_of(ProviderName::Codex, &["gpt-5-codex"], &prices);

    let rows = rows_json(&catalog, &[], &[], &prices);
    assert_eq!(rows.len(), 1);
    assert_eq!(rows[0]["cost"]["output"], 10.0);
}

#[test]
fn an_unpriced_model_is_not_advertised_at_all() {
    // This is the shape of the bug the route had: with an empty snapshot the catalogue is
    // empty, so the page answered `[]` on a database holding hundreds of priced models.
    // The fix is that `list` reads the snapshot; this test pins why it must.
    let catalog = catalog_of(ProviderName::Mistral, &["mixtral"], &[]);
    assert_eq!(catalog.entries().len(), 0);
    assert!(rows_json(&catalog, &[], &[], &[]).is_empty());
}

#[test]
fn a_disabled_model_is_added_back_with_every_key_present() {
    let account = crate::routes::admin::accounts::row_with_secret("sk-1");
    let markers = [DisabledModelRow {
        id: "marker-1".to_owned(),
        provider: "openai".to_owned(),
        model: "gpt-4o".to_owned(),
        created_at: stamp(),
    }];
    let prices = [priced("openai", "gpt-4o", "GPT-4o", json!({ "reasoning": true }))];
    let lists = [AccountModelList {
        provider: ProviderName::Openai,
        models: vec!["gpt-4o".to_owned()],
        active: true,
    }];
    let catalog = build_model_catalog(CatalogInput {
        accounts: &lists,
        prices: &prices,
        disabled: &markers,
        now_unix: 1_800_000_000,
    });
    assert_eq!(catalog.entries().len(), 0, "the catalogue hides the disabled model");

    let rows = rows_json(&catalog, std::slice::from_ref(&account), &markers, &prices);
    let retired = rows
        .iter()
        .find(|row| row["id"] == "gpt-4o")
        .expect("the switched-off model is still listed");
    assert_eq!(retired["enabled"], false);
    for key in ["name", "family", "description", "modalities", "contextWindow", "cost", "pricing"] {
        assert!(
            retired.get(key).is_some(),
            "{key} must be present even as null: a missing key renders as undefined"
        );
    }
    assert_eq!(retired["reasoning"], false, "nothing is claimed about a dropped row");
}
