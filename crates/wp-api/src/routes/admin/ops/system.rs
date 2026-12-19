//! `/system` — routing, aliases, the instance spend cap, and the caller's own capabilities.
//!
//! ## Read with one permission, write with another
//!
//! `/system/budget`, `/system/routing` and `/system/aliases` read with `usage.view` and write
//! with `settings.manage`. That split is the point: an operator who may look at what the
//! gateway is doing is not automatically someone who may change where traffic goes.
//!
//! ## `routing.blob` and `model.aliases` are `system_settings`, not registry settings
//!
//! They are structures a module reads, not scalars with bounds (`AGENTS.md` §8). The instance
//! cap is the third: it is a budget document, so it goes through the same parser the request
//! path uses rather than through the registry.
//!
//! ## Aliases are validated, never repaired
//!
//! [`wp_admin::catalog::aliases::validate_aliases`] refuses an alias that points at another
//! alias (a chain deadlocks routing silently) and one that shadows a real model id (which of
//! the two wins would depend on a lookup order the operator cannot see). An unknown **target**
//! is only a warning — the price snapshot lags the catalogue — so the write stores what was
//! sent after the two hard rules pass.
//!
//! ## A cap of zero is refused, not clamped
//!
//! `wp-admin`'s `parse_budget` answers three outcomes rather than an `Option`, because
//! "spend nothing" and "unlimited" are both plausible readings of `0`. A malformed value
//! means **no cap**, which is the direction that cannot turn a JSON typo into an outage.

use std::sync::Arc;

use axum::extract::{Query, State};
use axum::Json;
use serde::Deserialize;
use serde_json::{json, Value};
use wp_admin::catalog::aliases::{index, parse_aliases, resolve, validate_aliases, SETTING_KEY};

use crate::error::ApiError;
use crate::routes::admin::gate::{SettingsManage, UsageView, Who};
use crate::routes::admin::respond::{invalid, ok, ok_list, Reply};
use crate::state::AppState;

use super::routing_payload;

/// The caller's own capabilities, so the sidebar can hide what the role cannot do.
///
/// JWT only: a viewer must be able to ask what they may do, and a permission gate on this
/// route would make the answer unreachable for exactly the people who need it.
pub(crate) async fn capabilities(who: Who) -> Reply {
    Ok(ok(json!({
        "canManageSettings": who.may(wp_types::permissions::Permission::SettingsManage),
        "canViewUsage": who.may(wp_types::permissions::Permission::UsageView),
        "canViewAllUsage": who.may(wp_types::permissions::Permission::UsageViewAll),
    })))
}

const BUDGET_KEY: &str = crate::wiring::budget::INSTANCE_BUDGET_KEY;
const UPSERT: &str = "INSERT INTO system_settings (key, value, updated_at) VALUES ($1,$2, now()) \
                      ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()";

/// Read one stored blob, or `None` when the key is absent.
async fn stored(state: &AppState, key: &str) -> Result<Option<Value>, ApiError> {
    Ok(
        sqlx::query_scalar::<_, Value>("SELECT value FROM system_settings WHERE key = $1")
            .bind(key)
            .fetch_optional(&state.infra.pool)
            .await?,
    )
}

pub(crate) async fn instance_budget(_: UsageView, State(state): State<Arc<AppState>>) -> Reply {
    Ok(ok(stored(&state, BUDGET_KEY).await?.unwrap_or(Value::Null)))
}

/// Set or clear the instance cap. Clearing is a `DELETE`, because a cleared cap must be SQL
/// `NULL` rather than the JSON literal `null` (`AGENTS.md` §11 trap 11).
pub(crate) async fn instance_cap(
    who: SettingsManage,
    State(state): State<Arc<AppState>>,
    Json(body): Json<Value>,
) -> Reply {
    match wp_admin::budgets::parse_budget(&body).into_result() {
        Ok(Some(budget)) => {
            sqlx::query(UPSERT)
                .bind(BUDGET_KEY)
                .bind(json!({
                    "limitUsd": budget.limit_usd,
                    "period": budget.period.as_str(),
                    "action": budget.action.as_str(),
                }))
                .execute(&state.infra.pool)
                .await?;
            state.admin.budgets.invalidate().await;
            Ok(who.acted(ok(body)))
        }
        Ok(None) => {
            sqlx::query("DELETE FROM system_settings WHERE key = $1")
                .bind(BUDGET_KEY)
                .execute(&state.infra.pool)
                .await?;
            state.admin.budgets.invalidate().await;
            Ok(who.acted(ok(Value::Null)))
        }
        Err(err) => Err(ApiError::from(err)),
    }
}

pub(crate) async fn routing_get(_: UsageView, State(state): State<Arc<AppState>>) -> Reply {
    // The payload carries the stored document, the strategies and the per-account
    // priorities together: the page cannot render its select without the option list,
    // and it cannot show what `priority` would do without the accounts.
    Ok(ok(routing_payload::payload(&state.infra.pool).await?))
}

pub(crate) async fn routing_put(
    who: SettingsManage,
    State(state): State<Arc<AppState>>,
    Json(body): Json<Value>,
) -> Reply {
    // Stored normalised, not as sent: a strategy this build does not parse would be
    // saved happily and then routed as the default, which is a setting that lies.
    let document = routing_payload::normalise(Some(&body));
    sqlx::query(UPSERT)
        .bind(routing_payload::ROUTING_KEY)
        .bind(document.clone())
        .execute(&state.infra.pool)
        .await?;
    Ok(who.acted(ok(document)))
}

/// The stored alias array, as it was written.
async fn stored_aliases(state: &AppState) -> Result<Vec<Value>, ApiError> {
    Ok(stored(state, SETTING_KEY)
        .await?
        .and_then(|value| value.as_array().cloned())
        .unwrap_or_default())
}

pub(crate) async fn aliases_get(_: UsageView, State(state): State<Arc<AppState>>) -> Reply {
    Ok(ok_list(stored_aliases(&state).await?))
}

pub(crate) async fn aliases_put(
    who: SettingsManage,
    State(state): State<Arc<AppState>>,
    Json(body): Json<Value>,
) -> Reply {
    let rows = body
        .get("aliases")
        .and_then(Value::as_array)
        .cloned()
        .ok_or_else(|| invalid("VALIDATION_ERROR", "Send `aliases`: an array."))?;
    // A cycle and a shadowed real id are both refused here: an alias→alias chain deadlocks
    // routing silently, and which one wins would depend on an invisible order.
    let known: Vec<String> = sqlx::query_scalar::<_, String>("SELECT model FROM model_prices")
        .fetch_all(&state.infra.pool)
        .await
        .unwrap_or_default();
    // The validator takes the **parsed** list, not the raw JSON: a row whose `alias` or
    // `target` is missing is not an alias at all, and validating it would refuse a write for
    // a row the reader would ignore anyway.
    let stored = Value::Array(rows.clone());
    let aliases = parse_aliases(&stored);
    if let Err(fault) = validate_aliases(&aliases, &known) {
        return Err(invalid("VALIDATION_ERROR", fault.to_string()));
    }
    sqlx::query(UPSERT)
        .bind(SETTING_KEY)
        .bind(stored)
        .execute(&state.infra.pool)
        .await?;
    Ok(who.acted(ok(Value::Array(rows))))
}

#[derive(Debug, Deserialize, Default)]
pub(crate) struct AliasQuery {
    /// The name to resolve, when the caller is asking about one alias.
    alias: Option<String>,
}

/// Does this alias name resolve, and to what?
///
/// The route's whole purpose is to answer before a client sends the name and gets a 404 from
/// the model resolver, so the resolution rule is `wp-admin`'s [`resolve`] — the same one the
/// request path uses, including "disabled means it does not resolve".
pub(crate) async fn aliases_check(
    _: UsageView,
    State(state): State<Arc<AppState>>,
    Query(query): Query<AliasQuery>,
) -> Reply {
    let aliases = parse_aliases(&Value::Array(stored_aliases(&state).await?));
    let table = index(&aliases);
    let resolved = query.alias.as_deref().map(|name| {
        resolve(&table, name).map_or(Value::Null, |alias| {
            json!({
                "alias": alias.alias,
                "target": alias.target,
                "provider": alias.provider.map(|provider| provider.as_str()),
                "description": alias.description,
            })
        })
    });
    Ok(ok(json!({
        "aliases": aliases.len(),
        "targets": aliases.iter().map(|alias| alias.target.clone()).collect::<Vec<String>>(),
        "resolved": resolved,
    })))
}

pub(crate) async fn alias_providers(_: UsageView) -> Reply {
    Ok(ok_list(
        wp_types::ProviderName::ALL
            .iter()
            .map(|provider| json!({"id": provider.as_str(), "slug": provider.as_slug()}))
            .collect(),
    ))
}
