//! The two provider buttons: `models/sync` and `models/test`.
//!
//! Both end in a catalogue request, but not in the same one. [`super::ask`] owns the request
//! itself (endpoint, header dialect, minted Copilot token, Codex `client_version`) and the one
//! fallback: a provider that publishes no catalogue a credential can read is filled from
//! models.dev instead of asking the operator to type model ids by hand. This route owns only
//! what is the dashboard's: which account to ask with, the write-back rule, and the envelope.
//!
//! ## The write-back rule is not re-derived here
//!
//! `wp_admin::catalog::filter_sync_models` matches against `ModelPrice` **only** and answers
//! `None` when nothing matched, and a `None` leaves the stored list exactly as it was. That
//! is `AGENTS.md` §11 trap 5: consulting the catalogue being written made the emptiness
//! permanent — "listed 35 models, but the catalog knows none of them" forever. A sync that
//! matched nothing must report that, never overwrite.
//!
//! ## Why the first active account
//!
//! A catalogue is per **provider**, not per account, so one account answers for all of them.
//! The order is `priority DESC, created_at ASC` — the same order the router rotates, so a
//! sync asks the credential that traffic actually uses, and a provider holding one broken
//! and one working account does not report the broken one's failure for the pair.

use std::sync::Arc;

use axum::extract::{Path, State};
use axum::routing::post;
use axum::Router;
use serde_json::{json, Value};

use wp_adapters::discovery::Discovery;
use wp_adapters::ProviderName;
use wp_admin::catalog::filter_sync_models;
use wp_admin::pricing::PriceRow;
use wp_db::models::AccountRow;
use wp_types::Account;

use crate::error::ApiError;
use crate::routes::admin::gate::AccountsManage;
use crate::routes::admin::respond::{raw, Reply};
use crate::state::AppState;

use super::ask::{candidate, explain, provider_catalogue, Origin};

/// The two provider-facing buttons.
pub(crate) fn routes() -> Router<Arc<AppState>> {
    Router::new()
        .route("/providers/{provider}/models/sync", post(sync))
        .route("/providers/{provider}/models/test", post(test))
}

/// The account a catalogue request may use, and the list it currently holds.
const FIRST_ACTIVE: &str = "\
SELECT * FROM accounts WHERE provider = $1 AND active \
ORDER BY priority DESC, created_at ASC LIMIT 1";

/// Write the reconciled list back to every account of the provider.
///
/// Every account, not the one that answered: the list is the provider's, and leaving a
/// second account narrow makes the model it is pointed at unroutable on exactly that
/// credential.
/// Why a fetched id did not survive the filter.
///
/// The wording names the fix, because that is what the page shows: the skipped panel is an
/// instruction. It deliberately does not claim "not a chat model" for anything — the
/// discovery listing carries ids only, so that cause cannot be proven from here.
const NOT_PRICED_REASON: &str = "no price entry in the snapshot; refresh prices";

const WRITE_MODELS: &str =
    "UPDATE accounts SET models = $2::jsonb, updated_at = NOW() WHERE provider = $1";

/// Re-read the provider's catalogue and write it back to its accounts.
///
/// ## The envelope the page reads
///
/// `{success, data: ids, skippedModels: [{id, reason}], priceSnapshot: {syncedAt}, message}`.
/// `data` rather than `models` because the page assigns the response straight into the list
/// it renders, and `skippedModels` rather than a count because the two causes need opposite
/// fixes: a model missing from the price snapshot is fixed by refreshing prices, while a
/// non-chat model (embedding, OCR, speech) is deliberately excluded and no refresh will ever
/// make it routable. A flat "N skipped" sent the operator down the wrong path.
async fn sync(
    _: AccountsManage,
    State(state): State<Arc<AppState>>,
    Path(provider): Path<String>,
) -> Reply {
    let (name, spec) = spec_for(&state, &provider)?;
    let (account, stored) = askable(&state, name).await?;
    let (found, origin) = candidate(&state, &spec, &account).await?;
    let prices = load_prices(&state).await;
    let snapshot = price_snapshot(&state).await;
    let Some(mut models) = filter_sync_models(name, &found.models, &prices) else {
        // Nothing matched: the stored list stays, and the operator is told why rather
        // than shown a successful sync that changed nothing.
        return Ok(raw(json!({
            "success": false,
            "provider": name,
            "data": stored,
            "models": stored,
            "fetched": found.models.len(),
        "source": origin.as_str(),
            "synced": false,
            "skippedModels": skipped(&found.models, &[], name, &prices),
            "priceSnapshot": snapshot,
            "message": "No listed model has a price entry yet, so the stored list was kept. \
                        Refresh prices and sync again.",
        })));
    };
    // Mistral fronts DeepSeek/GLM ids its own `/models` omits; only that provider
    // extends its list from the models.dev price snapshot. Account-scoped
    // providers (Codex, OpenCode) keep exactly what they returned.
    if name == ProviderName::Mistral {
        let billing = wp_admin::pricing::price_provider(name);
        for row in prices.iter().filter(|row| row.billing == billing) {
            if !models.contains(&row.model) {
                models.push(row.model.clone());
            }
        }
    }
    sqlx::query(WRITE_MODELS)
        .bind(name.as_str())
        .bind(serde_json::to_value(&models).unwrap_or(Value::Null))
        .execute(&state.infra.pool)
        .await?;
    Ok(raw(json!({
        "success": true,
        "provider": name,
        "data": models,
        "models": models,
        "fetched": found.models.len(),
        "source": origin.as_str(),
        "synced": true,
        "latencyMs": found.latency_ms,
        "skippedModels": skipped(&found.models, &models, name, &prices),
        "priceSnapshot": snapshot,
        "message": synced_message(origin, models.len()),
    })))
}

/// The sentence the toast shows, which has to say where the list came from.
///
/// "Synced 63 models" alone reads as if the provider had answered. For the three providers
/// with no readable catalogue it did not, and an operator looking for a missing id needs to
/// know that models.dev is the source rather than the provider.
fn synced_message(origin: Origin, count: usize) -> String {
    match origin {
        Origin::Provider => format!("Synced {count} models"),
        Origin::ModelsDev => format!(
            "Synced {count} models from models.dev, the only catalogue this provider publishes"
        ),
    }
}
/// The ids the sync did not keep, with the one reason this gateway can prove.
///
/// A non-chat model is not distinguishable here: the discovery listing carries ids only, so
/// claiming that reason would be inventing evidence. The reason recorded is therefore always
/// the price snapshot gap, which is what the operator can act on.
fn skipped(fetched: &[String], kept: &[String], provider: ProviderName, prices: &[PriceRow]) -> Vec<Value> {
    let billing = wp_admin::pricing::price_provider(provider);
    fetched
        .iter()
        .map(|id| id.trim())
        .filter(|id| !id.is_empty())
        .filter(|id| !kept.iter().any(|model| model == id))
        .filter(|id| !prices.iter().any(|row| row.billing == billing && row.model == *id))
        .map(|id| json!({"id": id, "reason": NOT_PRICED_REASON}))
        .collect()
}

/// The instant the price snapshot carries, so the page can say how stale it is.
async fn price_snapshot(state: &AppState) -> Value {
    match crate::wiring::price_store::last_synced(&state.infra.pool).await {
        Ok(at) => json!({"syncedAt": at.map(|instant| instant.and_utc().to_rfc3339())}),
        // A read failure is not a claim that the snapshot is missing: the page shows the
        // button either way, and a wrong age would send the operator to the wrong fix.
        Err(_) => json!({"syncedAt": Value::Null}),
    }
}

/// Ask the provider whether its credential works, with one real catalogue request.
///
/// A catalogue read is the honest probe: it is an authenticated call the provider bills
/// nothing for, and it fails the way inference fails. `AGENTS.md` §11 trap 24 is why there
/// is no cheaper signal — Copilot advertises 56 models and serves the `gpt-4o` family, so a
/// listing proves the credential and says nothing about entitlement.
async fn test(
    _: AccountsManage,
    State(state): State<Arc<AppState>>,
    Path(provider): Path<String>,
) -> Reply {
    let (name, spec) = spec_for(&state, &provider)?;
    let (account, _) = askable(&state, name).await?;
    let found = match catalogue(&state, &spec, &account).await {
        Ok(found) => found,
        // The page reads `data.success` and `data.error.message` and shows the checkmark
        // otherwise, so a refusal has to be an answer: a 5xx envelope would be caught by its
        // `catch` and toasted as a network failure, and `success` would never read false.
        Err(error) => {
            return Ok(raw(json!({
                "success": false,
                "error": {"code": "TEST_FAILED", "message": error.message()},
            })))
        }
    };
    Ok(raw(json!({
        "success": true,
        "provider": name,
        "latencyMs": found.latency_ms,
        "models": found.models.len(),
    })))
}

/// The provider's spec, or a 404 naming what was asked for.
fn spec_for(
    state: &AppState,
    provider: &str,
) -> Result<(ProviderName, wp_adapters::ProviderSpec), ApiError> {
    let name: ProviderName = provider
        .trim()
        .to_ascii_lowercase()
        .parse()
        .map_err(|_| ApiError::not_found(format!("No provider named \"{provider}\".")))?;
    let spec = state
        .providers
        .registry
        .spec(name)
        .ok_or_else(|| ApiError::not_found(format!("No provider named \"{provider}\".")))?;
    Ok((name, spec.clone()))
}

/// The account to ask with, plus the list it currently holds.
///
/// `404 NO_ACCOUNT` is the TS answer and the useful one: with no credential there is nothing
/// to probe, and a 400 would suggest the request was malformed.
async fn askable(
    state: &AppState,
    provider: ProviderName,
) -> Result<(Account, Vec<String>), ApiError> {
    let row: Option<AccountRow> = sqlx::query_as(FIRST_ACTIVE)
        .bind(provider.as_str())
        .fetch_optional(&state.infra.pool)
        .await?;
    let row = row.ok_or_else(|| {
        ApiError::new(
            404,
            "NO_ACCOUNT",
            format!("No active account for {provider}."),
        )
    })?;
    let stored = row.models.value().cloned().unwrap_or_default();
    let account = row.into_domain().map_err(|err| {
        ApiError::unavailable(
            "ACCOUNT_UNREADABLE",
            format!("That account cannot be read: {err}"),
        )
    })?;
    Ok((account, stored))
}

/// Ask one account's provider for its catalogue, resolving the spec from the account.
///
/// The account probe (`POST /accounts/{id}/test`) is the same request: a provider's
/// `/models` is authenticated, so a 200 proves the credential and a 401 does not, and a
/// listing proves nothing about entitlement (`AGENTS.md` §11 trap 24).
pub(crate) async fn ask_about(state: &AppState, account: &Account) -> Result<Discovery, ApiError> {
    let spec = state.providers.registry.spec(account.provider).ok_or_else(|| {
        ApiError::not_found(format!("No provider named \"{}\".", account.provider))
    })?;
    catalogue(state, spec, account).await
}

/// One catalogue request, with its failure mapped to the dashboard's envelope.
async fn catalogue(
    state: &AppState,
    spec: &wp_adapters::ProviderSpec,
    account: &Account,
) -> Result<Discovery, ApiError> {
    provider_catalogue(state, spec, account).await.map_err(explain)
}


/// Every stored price row, oldest irrelevant: `filter_sync_models` reads keys only.
///
/// The query lives in [`crate::wiring::price_store`] so the sync and the Models page cannot
/// disagree about what the snapshot contains — the page answered an empty table for weeks
/// while this function held the only copy of the statement that worked.
async fn load_prices(state: &AppState) -> Vec<PriceRow> {
    match crate::wiring::price_store::load(&state.infra.pool).await {
        Ok(rows) => rows,
        // An unreadable snapshot must not become "nothing is priced": that answer would
        // make every sync write an empty list, which is the trap this rule exists for.
        Err(err) => {
            tracing::warn!(%err, "could not read the price snapshot for a sync");
            Vec::new()
        }
    }
}

#[cfg(test)]
mod tests;
