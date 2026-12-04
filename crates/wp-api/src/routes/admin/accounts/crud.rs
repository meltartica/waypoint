//! The five writes, the one list, and the credential probe.
//!
//! A bulk import runs every entry through the **same** gate and the same provider check as a
//! single create: an import is not a way around `accounts.manage`, and a typo in row three
//! must not silently create two accounts and skip one.
//!
//! Deleting an account is a **hard** delete. A disabled row someone can re-enable is a row a
//! leaked credential survives, so `DELETE` is what removes a key from the pool.

use std::sync::Arc;

use axum::extract::{Path, State};
use axum::Json;
use serde_json::{json, Value};
use wp_db::models::account::AccountRow;

use crate::routes::admin::gate::{AccountsManage, AccountsView};
use wp_types::Account;

use crate::routes::admin::providers::discovery::ask_about;
use crate::routes::admin::respond::{created, invalid, not_found, ok, ok_list, plain, text, Reply};
use crate::state::AppState;

use super::view::{account_view, models_of, provider_of};

const SELECT_ALL: &str = "SELECT * FROM accounts ORDER BY priority ASC, created_at ASC";

const INSERT: &str = "\
INSERT INTO accounts (provider, api_key, nickname, email, endpoint, org_id, priority, models, \
active, tenant_id, created_by_user_id, created_at, updated_at) \
VALUES ($1, $2, $3, $4, $5, $6, $7, $8, true, $9, $10, now(), now()) RETURNING *";

const UPDATE: &str = "UPDATE accounts SET nickname = COALESCE($2, nickname), \
email = COALESCE($3, email), endpoint = COALESCE($4, endpoint), \
org_id = COALESCE($5, org_id), priority = COALESCE($6, priority), \
models = COALESCE($7, models), updated_at = now() WHERE id = $1 RETURNING *";

const TOGGLE: &str =
    "UPDATE accounts SET active = NOT active, updated_at = now() WHERE id = $1 RETURNING *";

const DELETE: &str = "DELETE FROM accounts WHERE id = $1 RETURNING id";

const ONE: &str = "SELECT * FROM accounts WHERE id = $1";

/// One account, mapped to the domain type, or a 404.
///
/// A row this build cannot map is a **503**, not a 404: the row exists, and a provider id
/// the registry no longer knows is a migration problem rather than a missing account.
async fn load(state: &AppState, id: &str) -> Result<Account, crate::error::ApiError> {
    let row: Option<AccountRow> = sqlx::query_as(ONE)
        .bind(id)
        .fetch_optional(&state.infra.pool)
        .await?;
    let row = row.ok_or_else(|| not_found("Account"))?;
    row.into_domain().map_err(|err| {
        crate::error::ApiError::unavailable(
            "ACCOUNT_UNREADABLE",
            format!("That account cannot be read: {err}"),
        )
    })
}

pub(crate) async fn list(_: AccountsView, State(state): State<Arc<AppState>>) -> Reply {
    let rows = sqlx::query_as::<_, AccountRow>(SELECT_ALL)
        .fetch_all(&state.infra.pool)
        .await?;
    Ok(ok_list(rows.iter().map(account_view).collect()))
}

pub(crate) async fn create(
    who: AccountsManage,
    State(state): State<Arc<AppState>>,
    Json(body): Json<Value>,
) -> Reply {
    let provider = provider_of(
        &text(&body, "provider")
            .ok_or_else(|| invalid("VALIDATION_ERROR", "provider is required."))?,
    )?;
    let models = models_of(&body).unwrap_or_default();
    let row = sqlx::query_as::<_, AccountRow>(INSERT)
        .bind(provider.as_str())
        .bind(text(&body, "apiKey"))
        .bind(text(&body, "nickname"))
        .bind(text(&body, "email"))
        .bind(text(&body, "endpoint"))
        .bind(text(&body, "orgId"))
        .bind(body.get("priority").and_then(Value::as_i64).unwrap_or(0) as i32)
        .bind(wp_db::JsonColumn::value_of(models))
        .bind(text(&body, "tenantId"))
        .bind(who.user_id())
        .fetch_one(&state.infra.pool)
        .await?;
    Ok(who.acted(created(account_view(&row))))
}

/// Add several accounts at once. The same shape as one, and the same gate: a bulk import is
/// not a way around `accounts.manage`.
pub(crate) async fn bulk(
    who: AccountsManage,
    State(state): State<Arc<AppState>>,
    Json(body): Json<Value>,
) -> Reply {
    let rows = body
        .get("accounts")
        .and_then(Value::as_array)
        .cloned()
        .ok_or_else(|| invalid("VALIDATION_ERROR", "Send `accounts`: an array."))?;
    let mut created_rows = Vec::new();
    for entry in rows {
        let raw = text(&entry, "provider")
            .ok_or_else(|| invalid("VALIDATION_ERROR", "every account needs a provider."))?;
        let provider = provider_of(&raw)?;
        let row = sqlx::query_as::<_, AccountRow>(INSERT)
            .bind(provider.as_str())
            .bind(text(&entry, "apiKey"))
            .bind(text(&entry, "nickname"))
            .bind(text(&entry, "email"))
            .bind(text(&entry, "endpoint"))
            .bind(text(&entry, "orgId"))
            .bind(entry.get("priority").and_then(Value::as_i64).unwrap_or(0) as i32)
            .bind(wp_db::JsonColumn::value_of(
                models_of(&entry).unwrap_or_default(),
            ))
            .bind(text(&entry, "tenantId"))
            .bind(who.user_id())
            .fetch_one(&state.infra.pool)
            .await?;
        created_rows.push(account_view(&row));
    }
    Ok(who.acted(created(Value::Array(created_rows))))
}

pub(crate) async fn update(
    who: AccountsManage,
    State(state): State<Arc<AppState>>,
    Path(id): Path<String>,
    Json(body): Json<Value>,
) -> Reply {
    let row = sqlx::query_as::<_, AccountRow>(UPDATE)
        .bind(&id)
        .bind(text(&body, "nickname"))
        .bind(text(&body, "email"))
        .bind(text(&body, "endpoint"))
        .bind(text(&body, "orgId"))
        .bind(body.get("priority").and_then(Value::as_i64).map(|v| v as i32))
        .bind(models_of(&body).map(wp_db::JsonColumn::value_of))
        .fetch_optional(&state.infra.pool)
        .await?
        .ok_or_else(|| not_found("Account"))?;
    Ok(who.acted(ok(account_view(&row))))
}

/// Pause or resume routing to one account.
pub(crate) async fn toggle(
    who: AccountsManage,
    State(state): State<Arc<AppState>>,
    Path(id): Path<String>,
) -> Reply {
    let row = sqlx::query_as::<_, AccountRow>(TOGGLE)
        .bind(&id)
        .fetch_optional(&state.infra.pool)
        .await?
        .ok_or_else(|| not_found("Account"))?;
    Ok(who.acted(ok(account_view(&row))))
}

/// Remove one account. A removed credential stops being spendable immediately, which is why
/// this is a hard delete: a disabled row someone can re-enable is one a leaked key survives.
pub(crate) async fn remove(
    who: AccountsManage,
    State(state): State<Arc<AppState>>,
    Path(id): Path<String>,
) -> Reply {
    sqlx::query_scalar::<_, String>(DELETE)
        .bind(&id)
        .fetch_optional(&state.infra.pool)
        .await?
        .ok_or_else(|| not_found("Account"))?;
    Ok(who.acted(plain()))
}

/// Validate one account's credential against its provider.
///
/// The probe is a real authenticated catalogue read (`/models`), because that is the only
/// truthful check: Copilot advertises 56 models and serves the `gpt-4o` family, so a
/// listing proves the credential works and says nothing about entitlement
/// (`AGENTS.md` §11 trap 24). A provider with no readable catalogue is the one case where
/// no probe exists at all, and it says so instead of implying a pass.
///
/// A failed probe answers **200 with `ok: false`**, matching the TS route: a credential
/// that does not work is a result the operator asked for, not a transport error, and the
/// dashboard renders the sentence next to the row.
pub(crate) async fn probe(
    who: AccountsManage,
    State(state): State<Arc<AppState>>,
    Path(id): Path<String>,
) -> Reply {
    let account = load(&state, &id).await?;
    let answer = match ask_about(&state, &account).await {
        Ok(found) => json!({
            "ok": true,
            "latencyMs": found.latency_ms,
            "models": found.models.len(),
            "message": format!("Credential works, responded in {}ms", found.latency_ms),
        }),
        Err(err) => json!({
            "ok": false,
            "code": err.code(),
            "message": err.message(),
        }),
    };
    Ok(who.acted(ok(answer)))
}
