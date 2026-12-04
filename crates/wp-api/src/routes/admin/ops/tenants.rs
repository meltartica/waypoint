//! `/tenants` — a named pool of accounts, and the two memberships that point at it.
//!
//! ## A tenant is not a security boundary
//!
//! It pools accounts. Two tenants share `requests`, `audit_logs` and the instance settings,
//! and permissions still come from the role (`AGENTS.md` §7). Nothing in this file may be
//! read as an authorization check, which is why the reads are gated on `usage.view` and the
//! writes on `settings.manage` rather than on anything tenant-shaped.
//!
//! ## Membership lives on the user
//!
//! `PUT /tenants/{id}/users/{userId}` writes `users.tenant_id`, so re-assigning someone moves
//! every credential at once instead of leaving one account behind. Accounts carry their own
//! `tenant_id` for the shared pool, which is why that is a second route and not the same one.
//!
//! ## Deleting reports what moved
//!
//! `ON DELETE SET NULL` sends members and accounts to shared. "Moved 4 accounts to shared" is
//! the answer an operator wants; a bare `{success:true}` leaves them to check.

use std::sync::Arc;

use axum::extract::{Path, State};
use axum::Json;
use serde_json::{json, Value};
use wp_db::models::tenant::TenantRow;

use crate::routes::admin::gate::{AccountsManage, SettingsManage, UsageView, UsersManage};
use crate::routes::admin::respond::{conflict, created, invalid, iso, not_found, ok, ok_list, plain, text, Reply};
use crate::state::AppState;

fn tenant_json(row: &TenantRow) -> Value {
    json!({
        "id": row.id, "name": row.name, "slug": row.slug, "active": row.active,
        "createdAt": iso(row.created_at),
    })
}

pub(crate) async fn list(_: UsageView, State(state): State<Arc<AppState>>) -> Reply {
    let rows = sqlx::query_as::<_, TenantRow>("SELECT * FROM tenants ORDER BY name ASC")
        .fetch_all(&state.infra.pool)
        .await?;
    Ok(ok_list(rows.iter().map(tenant_json).collect()))
}

pub(crate) async fn create(
    who: SettingsManage,
    State(state): State<Arc<AppState>>,
    Json(body): Json<Value>,
) -> Reply {
    let name = text(&body, "name").ok_or_else(|| invalid("VALIDATION_ERROR", "A name is required."))?;
    let slug = text(&body, "slug").ok_or_else(|| invalid("VALIDATION_ERROR", "A slug is required."))?;
    if !TenantRow::slug_is_url_safe(&slug) {
        return Err(invalid("VALIDATION_ERROR", "The slug must be URL-safe."));
    }
    let row = sqlx::query_as::<_, TenantRow>(
        "INSERT INTO tenants (id, name, slug, active, created_at, updated_at) \
         VALUES ($1,$2,$3,true, now(), now()) RETURNING *",
    )
    .bind(uuid::Uuid::new_v4().to_string())
    .bind(name)
    .bind(slug)
    .fetch_optional(&state.infra.pool)
    .await?
    .ok_or_else(|| conflict("SLUG_TAKEN", "That slug is already in use."))?;
    Ok(who.acted(created(tenant_json(&row))))
}

pub(crate) async fn update(
    who: SettingsManage,
    State(state): State<Arc<AppState>>,
    Path(id): Path<String>,
    Json(body): Json<Value>,
) -> Reply {
    let row = sqlx::query_as::<_, TenantRow>(
        "UPDATE tenants SET name = COALESCE($2, name), active = COALESCE($3, active), \
         updated_at = now() WHERE id = $1 RETURNING *",
    )
    .bind(&id)
    .bind(text(&body, "name"))
    .bind(body.get("active").and_then(Value::as_bool))
    .fetch_optional(&state.infra.pool)
    .await?
    .ok_or_else(|| not_found("Tenant"))?;
    Ok(who.acted(ok(tenant_json(&row))))
}

/// Deleting a tenant moves its members and accounts to shared (`ON DELETE SET NULL`) and
/// reports how many.
pub(crate) async fn remove(
    who: SettingsManage,
    State(state): State<Arc<AppState>>,
    Path(id): Path<String>,
) -> Reply {
    let users = sqlx::query_scalar::<_, i64>("SELECT count(*)::int8 FROM users WHERE tenant_id = $1")
        .bind(&id)
        .fetch_one(&state.infra.pool)
        .await?;
    let accounts =
        sqlx::query_scalar::<_, i64>("SELECT count(*)::int8 FROM accounts WHERE tenant_id = $1")
            .bind(&id)
            .fetch_one(&state.infra.pool)
            .await?;
    let affected = sqlx::query("DELETE FROM tenants WHERE id = $1")
        .bind(&id)
        .execute(&state.infra.pool)
        .await?
        .rows_affected();
    if affected == 0 {
        return Err(not_found("Tenant"));
    }
    Ok(who.acted(ok(json!({"movedUsers": users, "movedAccounts": accounts}))))
}

/// Membership lives on the **user**, so re-assigning someone moves every credential at once.
pub(crate) async fn assign_user(
    who: UsersManage,
    State(state): State<Arc<AppState>>,
    Path((id, user_id)): Path<(String, String)>,
) -> Reply {
    sqlx::query("UPDATE users SET tenant_id = $2, updated_at = now() WHERE id = $1")
        .bind(&user_id)
        .bind(&id)
        .execute(&state.infra.pool)
        .await?;
    Ok(who.acted(plain()))
}

/// One account moved into the pool. Shared (`tenant_id IS NULL`) is the default state, not a
/// tenant of its own.
pub(crate) async fn assign_account(
    who: AccountsManage,
    State(state): State<Arc<AppState>>,
    Path((id, account_id)): Path<(String, String)>,
) -> Reply {
    sqlx::query("UPDATE accounts SET tenant_id = $2, updated_at = now() WHERE id = $1")
        .bind(&account_id)
        .bind(&id)
        .execute(&state.infra.pool)
        .await?;
    Ok(who.acted(plain()))
}
