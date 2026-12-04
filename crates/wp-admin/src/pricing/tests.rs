//! Tests for the many-to-one billing function and price resolution.

use super::*;
use std::collections::BTreeMap;

/// **The invariant.** `billing_provider` is many-to-one: `openai` and `codex`
/// both bill as models.dev's `openai`, and every other pair is one-to-one. An
/// inverted map kept only the last entry, which made a model served by the real
/// OpenAI account resolve to Codex, the provider that could not serve it.
#[test]
fn openai_and_codex_both_bill_as_openai_and_nothing_else_collides() {
    assert_eq!(billing_provider(ProviderName::Openai), Some("openai"));
    assert_eq!(billing_provider(ProviderName::Codex), Some("openai"));

    let mut counts: BTreeMap<&str, usize> = BTreeMap::new();
    for provider in ProviderName::ALL {
        if let Some(billing) = billing_provider(provider) {
            *counts.entry(billing).or_default() += 1;
        }
    }
    for (billing, count) in &counts {
        if *billing == "openai" {
            assert_eq!(*count, 2, "openai is the one many-to-one pair");
        } else {
            assert_eq!(*count, 1, "{billing} must map from exactly one provider");
        }
    }
    assert_eq!(counts.values().sum::<usize>(), ProviderName::ALL.len() - 1);
}

/// The reverse relation is a list, so both providers come back. A single-value
/// reverse lookup is the bug this replaces.
#[test]
fn the_reverse_relation_returns_every_provider() {
    let mut openai = billing_providers("openai");
    openai.sort();
    assert_eq!(openai, vec![ProviderName::Openai, ProviderName::Codex]);
    assert_eq!(billing_providers("anthropic"), vec![ProviderName::Anthropic]);
    assert!(billing_providers("nobody").is_empty(), "an unknown id maps to nothing");
    assert_eq!(billing_provider(ProviderName::DeepseekWeb), None, "always unpriced");
    assert_eq!(price_provider(ProviderName::DeepseekWeb), "deepseek_web");
}

/// A stored row projects into the view with the JSON column flattened and the
/// `(provider, model)` pair preserved — the pair is the unique key, because a
/// model id is not unique across providers.
#[test]
fn a_stored_row_projects_into_the_view() {
    use chrono::NaiveDate;
    use wp_db::JsonColumn;

    let at = NaiveDate::from_ymd_opt(2026, 1, 1)
        .expect("a real date")
        .and_hms_opt(0, 0, 0)
        .expect("a real time");
    let stored = ModelPriceRow {
        id: "p1".into(),
        provider: "openai".into(),
        model: "gpt-4o".into(),
        name: Some("GPT-4o".into()),
        input: 2.5,
        output: 10.0,
        cache_read: 1.25,
        cache_write: 0.0,
        config: JsonColumn::value_of(serde_json::json!({"limit": {"context": 128000, "output": 16384}})),
        source: "models.dev".into(),
        synced_at: at,
    };
    let view = PriceRow::from_stored(&stored);
    assert_eq!(view.key(), ("openai", "gpt-4o"));
    assert_eq!(view.display_name(), Some("GPT-4o"));
    assert_eq!(view.context_limit(), Some(128_000));
    assert_eq!(view.output_limit(), Some(16_384));
    assert_eq!(view.source, PriceSource::ModelsDev);
    assert_eq!(PriceSource::parse("provider"), PriceSource::Provider);
    assert_eq!(PriceSource::parse("models.dev:alias"), PriceSource::ModelsDevAlias);
    assert_eq!(PriceSource::parse("something-new"), PriceSource::Provider);
}

/// A price resolves exactly, then on the bare id after the last `/`. A provider
/// with no billing id stays unpriced rather than falling back to a guess.
#[test]
fn a_price_resolves_exactly_then_on_the_bare_id() {
    let rows = vec![
        PriceRow::priced("openai", "gpt-4o", "GPT-4o", 2.5, 10.0),
        PriceRow::priced("opencode", "glm-5.2", "GLM 5.2", 1.0, 2.0),
    ];
    assert_eq!(
        price_for(&rows, ProviderName::Openai, "gpt-4o").map(|row| row.model.as_str()),
        Some("gpt-4o")
    );
    assert_eq!(
        price_for(&rows, ProviderName::OpencodeZen, "subconscious/glm-5.2")
            .map(|row| row.model.as_str()),
        Some("glm-5.2"),
        "catalog ids are inconsistently scoped, so the bare id is the fallback"
    );
    assert!(price_for(&rows, ProviderName::Openai, "gpt-4o-mini").is_none());
    assert!(
        price_for(&rows, ProviderName::DeepseekWeb, "deepseek-chat").is_none(),
        "a provider with no billing id is unpriced, never guessed"
    );
}
