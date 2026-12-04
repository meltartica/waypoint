//! `GET /v1/models` — the OpenAI-compatible listing. **Unauthenticated by design.**
//!
//! Ported from `apps/api/src/routes/models.ts` and `buildModelCatalog`.
//!
//! ## No credential, on purpose
//!
//! `AGENTS.md` §11 trap 3: the listing is public because its audience is a client that has
//! not been configured yet. Re-adding auth would make it a step an operator has to discover
//! before their tool can start. The consequence is that this handler may not read anything
//! secret — it takes the **provider and the model ids** out of the account pool and nothing
//! else, so a bug here cannot leak an `api_key`, an OAuth token or an endpoint. The test at
//! the bottom plants every one of those on the account and asserts none of their values
//! reach the body.
//!
//! ## Aliases are listed here and only here
//!
//! A client cannot use a name it cannot discover, so an enabled alias is a row with
//! `owned_by: "waypoint"` and `waypoint_alias: true`. They stay out of the dashboard
//! catalog because that catalog is also what pricing, capability narrowing and the models
//! page read — an alias in there would be a routable model with no price.
//!
//! ## A claimed id the catalogue could not name is still listed
//!
//! `build_model_catalog` drops an id with no price row, and that rule belongs there: it is
//! what keeps a sync placeholder or an alias out of the routable set. But this surface
//! answers a different question — "which string may I send back to
//! `/v1/chat/completions`" — and an id an **active account claims** is exactly that.
//! `capableAccounts` narrows the pool from `Account.models`, so the request routes and is
//! recorded `unpriced`; the price row only adds a display name and capacity. Dropping such
//! an id here made `/v1/models` return an empty list on any install whose price snapshot
//! lagged (§11 trap 6), so a client could not discover a model it was allowed to use.

use std::sync::Arc;

use axum::extract::{Request, State};
use axum::response::{IntoResponse, Response};
use axum::Json;
use serde_json::{json, Value};
use wp_admin::catalog::aliases::{parse_aliases, ModelAlias, SETTING_KEY};
use wp_admin::catalog::{build_model_catalog, CatalogEntry, CatalogInput, ModelCatalog};

use crate::state::AppState;

use super::seams::request_seams;

/// The catalogue and the claimed ids it could not name.
///
/// One pool read, so the two halves cannot disagree about what an account claims.
struct Listing {
    catalog: ModelCatalog,
    /// Entries for ids an active account claims that no catalogue entry covers.
    claimed: Vec<Value>,
}

/// Build the listing from the sources this surface may read: accounts and nothing else.
async fn catalog(state: &AppState) -> Listing {
    let pool = state.providers.pool.accounts(None).await;
    let accounts: Vec<wp_admin::catalog::AccountModelList> = pool
        .iter()
        .map(|account| {
            let models: Vec<&str> = account.models.iter().map(String::as_str).collect();
            wp_admin::catalog::AccountModelList::new(account.account.provider, &models)
        })
        .collect();
    let now_unix = state.now_ms().div_euclid(1000);
    let catalog = build_model_catalog(CatalogInput {
        accounts: &accounts,
        // The price snapshot is the dashboard's read, and one that showed a stale price
        // would be worse than one showing none. This surface reports no price.
        prices: &[],
        disabled: &[],
        now_unix,
    });
    let mut claimed: Vec<Value> = Vec::new();
    for account in &pool {
        let provider = account.account.provider;
        for model in &account.models {
            let id = model.trim();
            if id.is_empty() || catalog.find(provider, id).is_some() {
                continue;
            }
            // Keyed on the pair: an id is not unique across providers (trap 4).
            if claimed
                .iter()
                .any(|entry| entry["id"] == json!(id) && entry["provider"] == json!(provider.as_str()))
            {
                continue;
            }
            claimed.push(json!({
                "id": id,
                "object": "model",
                "created": now_unix,
                "owned_by": provider.as_str(),
                "provider": provider.as_str(),
                // No price row means no display name either; the id is the name a client
                // sent and the string it will send again.
                "name": id,
            }));
        }
    }
    Listing { catalog, claimed }
}

/// One catalog entry as OpenAI's `model` object.
fn entry_json(entry: &CatalogEntry) -> Value {
    let mut object = json!({
        "id": entry.id,
        "object": "model",
        "created": entry.created,
        "owned_by": entry.owned_by(),
        "provider": entry.provider.as_str(),
        "name": entry.name,
    });
    if let Some(context) = entry.context_limit {
        object["limit"] = json!({ "context": context, "output": entry.output_limit });
        // Every spelling a client reads, because `Number.isInteger` on a missing field
        // leaves the model with no limit at all (AGENTS.md §11 trap 30).
        object["contextWindow"] = json!(context);
        object["context_length"] = json!(context);
    }
    if let Some(output) = entry.output_limit {
        object["maxOutputTokens"] = json!(output);
        object["max_output_tokens"] = json!(output);
    }
    if let Some(description) = &entry.description {
        object["description"] = json!(description);
    }
    object
}

/// One enabled alias, carrying its target's capacity so a client can size a request.
fn alias_json(alias: &ModelAlias, catalog: &ModelCatalog) -> Value {
    let target = catalog
        .entries()
        .iter()
        .find(|entry| entry.id == alias.target);
    let mut object = json!({
        "id": alias.alias,
        // The alias name is what a client sends, so it is the `id`.
        "object": "model",
        "created": target.map_or(0, |entry| entry.created),
        "owned_by": "waypoint",
        "name": alias.description.clone().unwrap_or_else(|| format!("{} ({})", alias.alias, alias.target)),
        "description": alias.description,
        "waypoint_alias": true,
        "waypoint_target": alias.target,
    });
    if let Some(provider) = alias.provider {
        object["waypoint_provider"] = json!(provider.as_str());
    }
    if let Some(context) = target.and_then(|entry| entry.context_limit) {
        object["limit"] = json!({ "context": context, "output": target.and_then(|entry| entry.output_limit) });
        object["contextWindow"] = json!(context);
        object["context_length"] = json!(context);
    }
    object
}

/// `GET /v1/models`.
pub async fn list(State(state): State<Arc<AppState>>, request: Request) -> Response {
    let seams = request_seams(&state, &request);
    let stored = seams.settings.rows().await;
    let aliases = stored
        .as_ref()
        .and_then(|rows| rows.get(SETTING_KEY))
        .cloned()
        .unwrap_or_else(|| json!({}));
    let Listing { catalog, claimed } = catalog(&state).await;
    let mut data: Vec<Value> = catalog.entries().iter().map(entry_json).collect();
    data.extend(claimed);
    data.extend(
        parse_aliases(&aliases)
            .iter()
            .filter(|alias| alias.enabled)
            .map(|alias| alias_json(alias, &catalog)),
    );
    Json(json!({ "object": "list", "data": data })).into_response()
}

#[cfg(test)]
mod tests;
