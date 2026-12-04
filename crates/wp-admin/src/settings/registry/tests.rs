//! Tests for the declaration list itself.

use super::*;

/// The registry is the contract with `AGENTS.md` §8: fifteen keys, and each one
/// appears once. A duplicate would be silently shadowed by the first, so the
/// count and the set are both asserted.
#[test]
fn the_registry_has_one_entry_per_documented_key() {
    const DOCUMENTED: [&str; 15] = [
        "auth.accessTokenTtl",
        "auth.refreshTokenTtl",
        "auth.sessionRetention",
        "accounts.quarantineMs",
        "routing.latencyTtlMs",
        "gateway.maxInflight",
        "gateway.maxBodyMb",
        "webSearch.timeoutMs",
        "webSearch.maxResults",
        "webhooks.expiryWindowMs",
        "oidc.metadataTtlMs",
        "oidc.jwksTtlMs",
        "oidc.ticketTtlMs",
        "prices.syncIntervalHours",
        "audit.maxPending",
    ];
    assert_eq!(REGISTRY_LEN, DOCUMENTED.len());
    for key in DOCUMENTED {
        assert!(definition(key).is_some(), "{key} is documented but not declared");
    }
    let mut keys: Vec<&str> = definitions().iter().map(|entry| entry.key).collect();
    keys.sort_unstable();
    let before = keys.len();
    keys.dedup();
    assert_eq!(keys.len(), before, "a duplicate key would shadow an entry: {keys:?}");
}

/// Every declaration is renderable: a label, a group and a description are what
/// the generated UI shows, and an empty one is a blank field nobody can explain.
#[test]
fn every_declaration_carries_the_text_the_ui_shows() {
    for entry in definitions() {
        assert!(!entry.label.is_empty(), "{} has no label", entry.key);
        assert!(!entry.group.is_empty(), "{} has no group", entry.key);
        assert!(!entry.description.is_empty(), "{} has no description", entry.key);
        assert!(entry.min.is_some() && entry.max.is_some(), "{} is unbounded", entry.key);
        assert_eq!(
            entry.is_duration(),
            entry.unit.is_some(),
            "{} declares a unit for a non-duration, or none for a duration",
            entry.key
        );
    }
}
