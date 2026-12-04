//! Disable markers, and why a switched-off model must still be listed.
//!
//! Ported from the `/providers/:provider/models` half of the dashboard routes.
//!
//! `disabled_models` holds **disable markers**, not an enable list: the default is
//! everything on, and a model nobody has touched has no row at all. An enable list
//! would need a row for every model that exists, and a newly synced model would be
//! invisible until someone wrote one.
//!
//! ## A disabled model must stay in the provider's model list
//!
//! A model sync only keeps ids the price snapshot can name (see
//! [`super::build::filter_sync_models`]), and a disabled model is not thereby
//! removed from `Account.models` — so the list this module is handed already holds
//! it. But a marker can outlive a list rewrite (an operator switches a model off, a
//! later sync writes a list that no longer contains it), and if the marker then had
//! nothing to attach to it would vanish from the provider's page — **and the switch
//! is the only way back**. So a marker whose id is missing from the stored list is
//! added back, flagged disabled: the switch stays reachable, which is the whole
//! point of showing a disabled row at all.
//!
//! Note the pair, always: `(provider, model)`. A lookup on the bare id reports a
//! false result for the provider that is still enabled (`AGENTS.md` §11 trap 4).

use std::collections::BTreeSet;

use wp_db::models::disabled_model::DisabledModelRow;
use wp_types::ProviderName;

/// One row of a provider's model list.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ProviderModel {
    /// The model id.
    pub id: String,
    /// True when a marker for this `(provider, id)` exists.
    pub disabled: bool,
}

impl ProviderModel {
    /// What the switch on the row should say.
    pub fn is_switch_on(&self) -> bool {
        !self.disabled
    }
}

/// The model list for one provider, with markers applied and missing ones added back.
///
/// Sorted by id, so the dashboard does not reorder itself between a sync and a
/// toggle. Blank ids from a malformed sync are dropped rather than rendered as an
/// empty row.
pub fn provider_models(
    stored: &[String],
    markers: &[DisabledModelRow],
    provider: ProviderName,
) -> Vec<ProviderModel> {
    let mut rows: Vec<ProviderModel> = Vec::new();
    let mut seen: BTreeSet<String> = BTreeSet::new();

    for model in stored {
        let id = model.trim();
        if id.is_empty() || !seen.insert(id.to_owned()) {
            continue;
        }
        rows.push(ProviderModel {
            id: id.to_owned(),
            disabled: false,
        });
    }

    let disabled: BTreeSet<&str> = markers
        .iter()
        .filter(|marker| marker.provider == provider.as_str())
        .map(|marker| marker.model.trim())
        .filter(|model| !model.is_empty())
        .collect();

    // The marker is the authority on whether a row is off; the stored list is the
    // authority on what exists. Union the two, which is what keeps the switch
    // reachable after a list rewrite.
    for row in &mut rows {
        row.disabled = disabled.contains(row.id.as_str());
    }
    for id in &disabled {
        if seen.insert((*id).to_owned()) {
            rows.push(ProviderModel {
                id: (*id).to_owned(),
                disabled: true,
            });
        }
    }

    rows.sort_by(|a, b| a.id.cmp(&b.id));
    rows
}

#[cfg(test)]
mod tests {
    use super::*;
    use chrono::NaiveDate;

    fn marker(provider: &str, model: &str) -> DisabledModelRow {
        let at = NaiveDate::from_ymd_opt(2026, 3, 1)
            .expect("a real date")
            .and_hms_opt(0, 0, 0)
            .expect("a real time");
        DisabledModelRow {
            id: format!("{provider}:{model}"),
            provider: provider.to_owned(),
            model: model.to_owned(),
            created_at: at,
        }
    }

    fn ids(rows: &[ProviderModel]) -> Vec<(&str, bool)> {
        rows.iter()
            .map(|row| (row.id.as_str(), row.disabled))
            .collect()
    }

    /// **The invariant.** A disabled model stays in the provider's model list, or it
    /// vanishes the moment it is switched off and its switch — the only way back —
    /// becomes unreachable.
    #[test]
    fn a_disabled_model_stays_in_the_providers_model_list() {
        let stored = vec!["gpt-4o".to_owned(), "gpt-4o-mini".to_owned()];
        let markers = vec![marker("openai", "gpt-4o")];
        let rows = provider_models(&stored, &markers, ProviderName::Openai);
        assert_eq!(
            ids(&rows),
            vec![("gpt-4o", true), ("gpt-4o-mini", false)],
            "the switched-off model is still listed, and still switchable"
        );
        assert!(!rows[0].is_switch_on());

        // A marker whose id a later list rewrite dropped is added back: otherwise the
        // switch would be gone and nothing could turn the model on again.
        let rewritten = vec!["gpt-4o-mini".to_owned()];
        let restored = provider_models(&rewritten, &markers, ProviderName::Openai);
        assert_eq!(ids(&restored), vec![("gpt-4o", true), ("gpt-4o-mini", false)]);
    }

    /// The marker addresses a pair. One provider's marker must not switch the same
    /// id off for another provider.
    #[test]
    fn a_marker_only_affects_its_own_provider() {
        let stored = vec!["gpt-4o".to_owned()];
        let markers = vec![marker("github_copilot", "gpt-4o")];
        let openai = provider_models(&stored, &markers, ProviderName::Openai);
        assert_eq!(ids(&openai), vec![("gpt-4o", false)]);
        let copilot = provider_models(&stored, &markers, ProviderName::GithubCopilot);
        assert_eq!(ids(&copilot), vec![("gpt-4o", true)]);
    }

    /// Blank and duplicate ids from a malformed sync render as one row, not as an
    /// empty switch and a duplicate.
    #[test]
    fn a_malformed_stored_list_renders_one_row_per_id() {
        let stored = vec![
            "gpt-4o".to_owned(),
            "  ".to_owned(),
            "gpt-4o".to_owned(),
            " gpt-4o-mini ".to_owned(),
        ];
        let rows = provider_models(&stored, &[], ProviderName::Openai);
        assert_eq!(ids(&rows), vec![("gpt-4o", false), ("gpt-4o-mini", false)]);
    }
}
