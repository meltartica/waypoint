//! `/models` — the admin model table and the gateway-wide switch.
//!
//! Ported from `apps/api/src/routes/models-admin.ts`. The page exists to answer one question
//! the public `/v1/models` listing cannot: **what is switched off**. A disabled model is
//! filtered *out* of the catalogue, so this route reads the catalogue for the routable rows
//! and then adds the disabled ones back from `Account.models` — you have to be able to see a
//! model to switch it back on (`AGENTS.md` §11 trap 7).
//!
//! ## The switch is keyed on the pair
//!
//! `(provider, model)`, never the model id alone: an id is not unique across providers
//! (trap 4), so a switch keyed on `"gpt-4o"` would turn off OpenAI's model when someone
//! meant Copilot's. [`TOGGLE_SQL`] filters on both columns and
//! `the_switch_is_keyed_on_the_provider_and_model_pair` asserts it.

mod rows;

use std::sync::Arc;

use axum::extract::State;
use axum::routing::{get, post};
use axum::{Json, Router};
use serde_json::{json, Value};
use sqlx::PgPool;
use wp_admin::catalog::{build_model_catalog, AccountModelList, CatalogInput};
use wp_db::models::account::AccountRow;
use wp_db::models::disabled_model::DisabledModelRow;
use wp_types::ProviderName;

use crate::routes::admin::gate::{ModelsManage, ModelsView};
use crate::routes::admin::respond::{ok_list, Reply};
use crate::error::ApiError;
use crate::state::AppState;
use crate::wiring::price_store;

use rows::rows_json;

/// `/models` reads and the toggle.
pub(crate) fn routes() -> Router<Arc<AppState>> {
    Router::new()
        .route("/models", get(list))
        .route("/models/toggle", post(toggle))
}

const ACCOUNTS: &str = "SELECT * FROM accounts WHERE active ORDER BY provider ASC, created_at ASC";
const MARKERS: &str = "SELECT * FROM disabled_models ORDER BY provider ASC, model ASC";

/// The marker is deleted by `(provider, model)` — the pair, never the id alone.
pub(crate) const UNMARK_SQL: &str =
    "DELETE FROM disabled_models WHERE provider = $1 AND model = $2";

/// Upserting the marker rather than creating it: two rapid toggles must not violate the
/// unique constraint, which would answer a 500 for a switch the operator just flicked.
pub(crate) const MARK_SQL: &str =
    "INSERT INTO disabled_models (id, provider, model, created_at) VALUES ($1, $2, $3, now()) \
     ON CONFLICT (provider, model) DO NOTHING";

async fn list(_: ModelsView, State(state): State<Arc<AppState>>) -> Reply {
    let accounts = sqlx::query_as::<_, AccountRow>(ACCOUNTS)
        .fetch_all(&state.infra.pool)
        .await?;
    let markers = sqlx::query_as::<_, DisabledModelRow>(MARKERS)
        .fetch_all(&state.infra.pool)
        .await?;

    let input: Vec<AccountModelList> = accounts
        .iter()
        .filter_map(|row| {
            let provider = ProviderName::ALL
                .iter()
                .copied()
                .find(|provider| provider.as_str() == row.provider)?;
            Some(AccountModelList {
                provider,
                models: row.models.value().cloned().unwrap_or_default(),
                active: row.active,
            })
        })
        .collect();

    // The snapshot is the catalogue's only source of a model's price **and of the fact that
    // the model exists**: `build_model_catalog` advertises an id only when a price row names
    // it. Passing an empty slice therefore did not drop a column, it emptied the page — the
    // reporter has to read this table before the page can show anything.
    let prices = price_store::load(&state.infra.pool)
        .await
        .map_err(|err| {
            // A failed read is not an empty catalogue: telling the operator "no models"
            // when the table could not be read hides a database problem behind a page that
            // looks merely empty.
            ApiError::unavailable(
                "PRICE_SNAPSHOT_UNREADABLE",
                format!("The price snapshot could not be read: {err}"),
            )
        })?;

    let catalog = build_model_catalog(CatalogInput {
        accounts: &input,
        prices: &prices,
        disabled: &markers,
        now_unix: state.now_ms().div_euclid(1000),
    });

    Ok(ok_list(rows_json(
        &catalog,
        &accounts,
        &markers,
        &prices,
    )))
}

/// Switch a model on or off gateway-wide.
///
/// Disabling writes a marker row and enabling deletes it, so the table stays proportional to
/// what is switched off rather than to the catalogue.
async fn toggle(
    who: ModelsManage,
    State(state): State<Arc<AppState>>,
    Json(body): Json<Value>,
) -> Reply {
    let provider = crate::routes::admin::providers::models_list::provider_of(
        &crate::routes::admin::respond::text(&body, "provider").ok_or_else(|| {
            crate::routes::admin::respond::invalid("VALIDATION_ERROR", "provider is required.")
        })?,
    )?;
    let model = crate::routes::admin::respond::text(&body, "model")
        .ok_or_else(|| crate::routes::admin::respond::invalid("VALIDATION_ERROR", "model is required."))?;
    let enabled = crate::routes::admin::respond::flag(&body, "enabled").ok_or_else(|| {
        crate::routes::admin::respond::invalid("VALIDATION_ERROR", "enabled must be a boolean.")
    })?;

    let pool: &PgPool = &state.infra.pool;
    if enabled {
        sqlx::query(UNMARK_SQL)
            .bind(provider.as_str())
            .bind(&model)
            .execute(pool)
            .await?;
    } else {
        sqlx::query(MARK_SQL)
            .bind(uuid::Uuid::new_v4().to_string())
            .bind(provider.as_str())
            .bind(&model)
            .execute(pool)
            .await?;
    }
    Ok(who.acted(crate::routes::admin::respond::ok(json!({
        "provider": provider.as_str(),
        "model": model,
        "enabled": enabled,
    }))))
}

#[cfg(test)]
mod tests {
    use super::*;

    /// **Trap 4 / invariant 12.** A model id is not unique across providers, so the switch is
    /// keyed on the pair. Keyed on the id alone, turning off Copilot's `gpt-4o` would take
    /// OpenAI's with it — and the reverse, which is the bug that shipped.
    ///
    /// The two statements key on the pair in the way their own shape allows: a `DELETE` spells
    /// it as a `WHERE`, an `INSERT` as the column list and the `ON CONFLICT` target. The first
    /// version asked the insert to contain a `WHERE` clause, which it cannot.
    #[test]
    fn the_switch_is_keyed_on_the_provider_and_model_pair() {
        assert!(
            UNMARK_SQL.contains("provider = $1 AND model = $2"),
            "the delete keys on the pair: {UNMARK_SQL}"
        );
        assert!(
            MARK_SQL.contains("(provider, model)") && MARK_SQL.contains("ON CONFLICT (provider, model)"),
            "the marker is inserted and re-inserted on the pair: {MARK_SQL}"
        );
        assert!(!UNMARK_SQL.contains("WHERE id ="), "the row id is not the key");
        assert!(!MARK_SQL.contains("model = $"), "an insert has no WHERE clause to key on");
    }

}
