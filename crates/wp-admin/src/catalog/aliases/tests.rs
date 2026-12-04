//! Tests for alias validation: chains, shadows and catalogue exclusion.

use super::*;
use crate::catalog::{build_model_catalog, AccountModelList, CatalogInput};
use crate::pricing::PriceRow;
use serde_json::json;

fn alias(name: &str, target: &str) -> ModelAlias {
    ModelAlias {
        alias: name.to_owned(),
        target: target.to_owned(),
        provider: None,
        description: None,
        enabled: true,
    }
}

/// **The invariant.** An alias must not point at another alias. Resolution is one
/// map lookup, so a chain is never followed and a cycle is a routing deadlock that
/// produces no error at all: the request resolves to a name that is not a model.
#[test]
fn an_alias_cycle_is_rejected_on_write() {
    let cyclic = vec![alias("fast", "faster"), alias("faster", "fast")];
    match validate_aliases(&cyclic, &["gpt-4o".to_owned()]) {
        Err(AliasFault::Chain { alias, target }) => {
            assert_eq!((alias.as_str(), target.as_str()), ("fast", "faster"));
        }
        other => panic!("a cycle must be refused, got {other:?}"),
    }
    // A self-reference is the one-element cycle and is refused by the same check.
    let itself = vec![alias("fast", "fast")];
    assert!(matches!(
        validate_aliases(&itself, &[]),
        Err(AliasFault::Chain { .. })
    ));
    // Case-insensitively, because the alias table is.
    let mixed = vec![alias("Fast", "gpt-4o"), alias("gpt-4o-latest", "FAST")];
    assert!(matches!(
        validate_aliases(&mixed, &[]),
        Err(AliasFault::Chain { .. })
    ));
    assert!(AliasFault::Chain {
        alias: "a".into(),
        target: "b".into()
    }
    .to_string()
    .contains("chains and cycles are not followed"));
}

/// **The invariant.** An alias must not shadow a real model id: which one wins
/// would depend on the order of a lookup the operator cannot see.
#[test]
fn an_alias_shadowing_a_real_model_id_is_rejected() {
    let shadowing = vec![alias("gpt-4o", "claude-sonnet-4-6")];
    match validate_aliases(&shadowing, &["gpt-4o".to_owned()]) {
        Err(AliasFault::Shadow { alias }) => assert_eq!(alias, "gpt-4o"),
        other => panic!("a shadow must be refused, got {other:?}"),
    }
    assert!(matches!(
        validate_aliases(&shadowing, &["GPT-4O".to_owned()]),
        Err(AliasFault::Shadow { .. })
    ));
    // The normal case is fine.
    let ok = vec![alias("fast", "gpt-4o")];
    assert!(validate_aliases(&ok, &["gpt-4o".to_owned()]).is_ok());
}

/// An unknown target is only a warning: the price snapshot lags, so a model that
/// shipped this morning is legitimately unknown when the alias is written.
#[test]
fn an_unknown_target_is_only_a_warning() {
    let fresh = vec![alias("luna", "gpt-6-luna")];
    assert_eq!(validate_aliases(&fresh, &["gpt-4o".to_owned()]), Ok(()));
}

/// **The invariant.** Aliases stay out of `build_model_catalog`, or they become
/// routable models with no price row.
#[test]
fn an_alias_is_never_a_catalogue_entry() {
    let stored = json!([
        {"alias": "fast", "target": "gpt-4o"},
        {"alias": "claude", "target": "claude-sonnet-4-6"}
    ]);
    let aliases = parse_aliases(&stored);
    assert_eq!(aliases.len(), 2);

    let prices = vec![
        PriceRow::priced("openai", "gpt-4o", "GPT-4o", 2.5, 10.0),
        PriceRow::priced("anthropic", "claude-sonnet-4-6", "Claude Sonnet 4.6", 3.0, 15.0),
    ];
    let accounts = vec![AccountModelList::new(
        ProviderName::Openai,
        &["gpt-4o", "fast"],
    )];
    let catalog = build_model_catalog(CatalogInput {
        accounts: &accounts,
        prices: &prices,
        disabled: &[],
        now_unix: 0,
    });
    // Even an account that somehow claims the alias id does not make it routable:
    // it has no price row, so the catalogue cannot name or price it.
    assert_eq!(catalog.ids(), vec!["gpt-4o"]);
    for alias in &aliases {
        assert!(
            !catalog.ids().contains(&alias.alias.as_str()),
            "{} must not be advertised as a model",
            alias.alias
        );
    }
}

/// Parsing is forgiving in the direction that matters: malformed entries are
/// skipped, a duplicate keeps the first, and absent `enabled` means enabled.
#[test]
fn parsing_skips_malformed_rows_and_defaults_to_enabled() {
    let stored = json!([
        {"alias": "fast", "target": "gpt-4o"},
        {"alias": "FAST", "target": "someone-else"},
        {"alias": "", "target": "gpt-4o"},
        {"alias": "no-target"},
        "not-an-object",
        {"alias": "slow", "target": "gpt-4o-mini", "enabled": false, "provider": "codex"},
        {"alias": "pinned", "target": "gpt-4o", "provider": "not-a-provider"},
    ]);
    let parsed = parse_aliases(&stored);
    let names: Vec<&str> = parsed.iter().map(|a| a.alias.as_str()).collect();
    assert_eq!(names, vec!["fast", "slow", "pinned"]);
    assert!(parsed[0].enabled, "absent means enabled");
    assert_eq!(parsed[0].target, "gpt-4o", "the first duplicate wins");
    assert!(!parsed[1].enabled);
    assert_eq!(parsed[1].provider, Some(ProviderName::Codex));
    assert_eq!(parsed[2].provider, None, "an unknown provider pin is dropped");

    // A text value written through raw SQL is parsed too; garbage is ignored.
    let as_text = json!("[{\"alias\":\"fast\",\"target\":\"gpt-4o\"}]");
    assert_eq!(parse_aliases(&as_text).len(), 1);
    assert!(parse_aliases(&json!("{not json")).is_empty());
    assert!(parse_aliases(&Value::Null).is_empty());
}

/// Resolution honours the enabled flag and is case-insensitive; a disabled alias
/// resolves to nothing rather than to its target.
#[test]
fn a_disabled_alias_resolves_to_nothing() {
    let parsed = parse_aliases(&json!([
        {"alias": "fast", "target": "gpt-4o"},
        {"alias": "slow", "target": "gpt-4o-mini", "enabled": false}
    ]));
    let table = index(&parsed);
    assert_eq!(
        resolve(&table, "FAST").map(|alias| alias.target.as_str()),
        Some("gpt-4o")
    );
    assert!(resolve(&table, "slow").is_none());
    assert!(resolve(&table, "not-an-alias").is_none());
    assert_eq!(table.len(), 2, "a disabled alias is still editable");
}
