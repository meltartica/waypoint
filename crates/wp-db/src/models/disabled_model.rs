//! `disabled_models`: rows are **disable markers**, not an enable list.
//!
//! The default is everything on. A model nobody has touched has no row here and is
//! advertised normally, which is why there is no `enabled` column: an enable list
//! would require a row for every model that exists, and a newly synced model would
//! be invisible until someone wrote one.
//!
//! Keyed on `(provider, model)` because one model id can be routable through
//! several providers and they are switched off independently (AGENTS.md §11
//! trap 4). A disabled model must still appear in
//! `/providers/:provider/models` — the switch is the only way back — so nothing in
//! this crate may treat a marker as a reason to hide a row.

use chrono::NaiveDateTime;
use sqlx::FromRow;

/// One row of `disabled_models`.
#[derive(Debug, Clone, FromRow)]
pub struct DisabledModelRow {
    /// Row id.
    pub id: String,
    /// Provider half of the key.
    pub provider: String,
    /// Model half of the key.
    pub model: String,
    /// When it was switched off.
    pub created_at: NaiveDateTime,
}

impl DisabledModelRow {
    /// The pair this marker disables.
    ///
    /// A helper rather than two fields, because the pairing is the whole point: a
    /// lookup on `model` alone reports a false result for the provider that is
    /// still enabled.
    #[must_use]
    pub fn key(&self) -> (&str, &str) {
        (self.provider.as_str(), self.model.as_str())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Two providers, one id: the marker must identify a pair, or switching a model
    /// off for one provider would look like switching it off everywhere.
    #[test]
    fn a_marker_addresses_a_provider_and_a_model() {
        let marker = DisabledModelRow {
            id: "d1".into(),
            provider: "openai".into(),
            model: "gpt-4o".into(),
            created_at: crate::test_support::epoch(),
        };
        assert_eq!(marker.key(), ("openai", "gpt-4o"));
        assert_ne!(marker.key(), ("codex", "gpt-4o"));
    }
}
