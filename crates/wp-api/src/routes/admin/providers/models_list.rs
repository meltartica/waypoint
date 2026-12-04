//! `GET /providers/{provider}/models` — one provider's model list, with its switches.
//!
//! ## `data` is a list of ids; `details` is what the cards render
//!
//! The page builds one card per model showing its display name, its context and output
//! limits and its prices ([`models_detail`]). Answering only `[{id, provider, enabled}]`
//! objects left every card without a name, so the list looked present and broken at once.
//! `data` stays `string[]` because the dashboard and QuickChat treat it as ids.
//!
//! ## Trap 7: a disabled model must stay in the list
//!
//! `wp-admin`'s `build_model_catalog()` **hides** a disabled model (it is absent from the
//! public `/v1/models` listing), so a page built from the catalogue alone loses the row the
//! moment it is switched off — and the switch that would turn it back on goes with it. That
//! is why the rows come from `Account.models` (what the last sync wrote), with the disable
//! markers applied as `enabled: false` rather than as a filter.
//!
//! ## `saved` tells the page which problem it has
//!
//! `saved: false` means the account has never synced a list; `saved: true` with an empty
//! `data` means it synced one and no id in it has a price row. Those need opposite responses
//! from the operator, so they are separate answers.
//!
//! ## This answer is flat, not enveloped
//!
//! `data` here is the page's list of ids, and `success` is the result of the read — not a
//! wrapper around it. Returning it through [`respond::ok`](crate::routes::admin::respond::ok)
//! produced `{data:{data:[…],details:[…]}}`, so `setModels()` received an object,
//! `models.map` threw `n.map is not a function`, and React unmounted the whole page: the
//! provider page rendered as a blank screen rather than as an empty list.

use std::collections::BTreeSet;
use std::sync::Arc;

use axum::extract::{Path, State};
use axum::routing::get;
use axum::Router;
use serde_json::json;
use wp_db::models::account::AccountRow;
use wp_db::models::disabled_model::DisabledModelRow;
use wp_types::ProviderName;

use crate::error::ApiError;
use crate::routes::admin::providers::models_detail;
use crate::routes::admin::gate::ModelsView;
use crate::routes::admin::respond::{raw, Reply};
use crate::state::AppState;

/// `/providers/{provider}/models` reads.
pub(crate) fn routes() -> Router<Arc<AppState>> {
    Router::new().route("/providers/{provider}/models", get(models))
}

const ACCOUNTS: &str =
    "SELECT * FROM accounts WHERE provider = $1 ORDER BY priority ASC, created_at ASC";
const MARKERS: &str = "SELECT * FROM disabled_models WHERE provider = $1";

/// Resolve the `{provider}` segment, refusing an id this gateway does not register.
pub(crate) fn provider_of(raw: &str) -> Result<ProviderName, ApiError> {
    ProviderName::ALL
        .iter()
        .copied()
        .find(|provider| provider.as_str() == raw || provider.as_slug() == raw)
        .ok_or_else(|| {
            ApiError::bad_request(
                "VALIDATION_ERROR",
                format!("\"{raw}\" is not a provider this gateway registers."),
            )
        })
}

async fn models(
    _: ModelsView,
    State(state): State<Arc<AppState>>,
    Path(provider): Path<String>,
) -> Reply {
    let provider = provider_of(&provider)?;
    let accounts = sqlx::query_as::<_, AccountRow>(ACCOUNTS)
        .bind(provider.as_str())
        .fetch_all(&state.infra.pool)
        .await?;
    // No active account means there is no list to show, and the page needs to hear that as a
    // refusal rather than as "this provider has zero models": the first is fixed by adding a
    // credential, the second by syncing.
    if !accounts.iter().any(|account| account.active) {
        return Err(ApiError::new(
            404,
            "NO_ACCOUNT",
            "No active account for this provider",
        ));
    }
    let markers = sqlx::query_as::<_, DisabledModelRow>(MARKERS)
        .bind(provider.as_str())
        .fetch_all(&state.infra.pool)
        .await?;

    // `saved` distinguishes "never synced" from "synced and nothing usable", which are two
    // different problems for the operator.
    let saved = accounts
        .iter()
        .any(|account| account.models.value().is_some());
    if !saved {
        return Ok(raw(
            json!({"success": true, "data": [], "details": [], "saved": false}),
        ));
    }

    let stored: Vec<String> = accounts
        .iter()
        .flat_map(|account| account.models.value().cloned().unwrap_or_default())
        .collect();
    let disabled: BTreeSet<String> = markers.iter().map(|row| row.model.clone()).collect();
    let prices = crate::wiring::price_store::load(&state.infra.pool)
        .await
        .map_err(|error| ApiError::unavailable("PRICE_SNAPSHOT_UNREADABLE", error))?;
    let details = models_detail::details(
        &stored,
        &prices,
        wp_admin::pricing::price_provider(provider),
        &disabled,
    );
    Ok(raw(json!({
        "success": true,
        "data": models_detail::ids_of(&details),
        "details": details,
        "saved": true,
    })))
}

#[cfg(test)]
mod tests {
    use super::*;
    use wp_admin::catalog::provider_models;
    use wp_admin::catalog::CatalogEntry;

    fn marker(provider: ProviderName, model: &str) -> DisabledModelRow {
        DisabledModelRow {
            id: format!("marker-{model}"),
            provider: provider.as_str().to_owned(),
            model: model.to_owned(),
            created_at: chrono::DateTime::from_timestamp(0, 0)
                .expect("epoch")
                .naive_utc(),
        }
    }

    /// **Invariant 12, second half.** A disabled model stays in its provider's model list,
    /// because a model that vanishes the moment it is switched off takes its switch with it
    /// and can never be switched back on.
    #[test]
    fn a_disabled_model_stays_in_its_provider_list() {
        let stored = vec!["gpt-4o".to_owned(), "o3".to_owned()];
        let rows = provider_models(&stored, &[marker(ProviderName::Openai, "o3")], ProviderName::Openai);
        assert_eq!(rows.len(), 2, "both rows are present: {rows:?}");
        let o3 = rows
            .iter()
            .find(|row| row.id == "o3")
            .expect("the disabled model is still listed");
        assert!(!o3.is_switch_on(), "and the switch reads off");
        assert!(rows
            .iter()
            .find(|row| row.id == "gpt-4o")
            .expect("the enabled model")
            .is_switch_on());
    }

    /// A marker whose model is not in any account's stored list is **added back**: the
    /// marker is the authority on "off", the stored list on "exists", and a list rewritten
    /// by a later sync must not lose the row.
    #[test]
    fn a_marker_survives_a_rewritten_model_list() {
        let rows = provider_models(&[], &[marker(ProviderName::Openai, "gpt-4o")], ProviderName::Openai);
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].id, "gpt-4o");
        assert!(!rows[0].is_switch_on());
    }

    /// **Invariant 12, first half.** `/v1/models`-style aliases stay out of the catalogue.
    /// An alias is a name a client sends; a catalogue entry is a routable model with a
    /// price, so an alias in the catalogue becomes an unpriced model nothing can serve.
    ///
    /// The aliases are read with `wp_admin::catalog::aliases::parse_aliases`, which is the
    /// parser the alias routes use: it ignores an incomplete row rather than refusing the
    /// list, so a stored row missing `enabled` still counts. `wp-db`'s reader is the strict
    /// storage one (it deserialises the whole array and answers empty on one bad row), and
    /// that strictness is not what "is this alias in the catalogue" is about.
    #[test]
    fn an_alias_is_never_a_catalogue_entry() {
        use serde_json::json;
        use wp_admin::catalog::aliases::parse_aliases;
        use wp_admin::catalog::{build_model_catalog, AccountModelList, CatalogInput};
        use wp_admin::pricing::PriceRow;

        let aliases = parse_aliases(&json!([
            {"alias": "fast", "target": "gpt-4o"},
            {"alias": "smart", "target": "o3"},
        ]));
        assert_eq!(aliases.len(), 2, "the alias table is read");

        let prices = vec![PriceRow::priced("openai", "gpt-4o", "GPT-4o", 2.5, 10.0)];
        let catalog = build_model_catalog(CatalogInput {
            accounts: &[AccountModelList::new(ProviderName::Openai, &["gpt-4o"])],
            prices: &prices,
            disabled: &[],
            now_unix: 0,
        });
        assert!(
            catalog.ids().contains(&"gpt-4o"),
            "the real model is routable: {:?}",
            catalog.ids()
        );
        for alias in &aliases {
            assert!(
                !catalog.ids().contains(&alias.alias.as_str()),
                "{} must stay out of the catalogue",
                alias.alias
            );
        }
        // And an entry always names itself: a catalogue row with no id would be a model no
        // client can call.
        let _: Option<&CatalogEntry> = catalog.entries().first();
        assert!(catalog.entries().iter().all(|entry| !entry.id.is_empty()));
    }
}
