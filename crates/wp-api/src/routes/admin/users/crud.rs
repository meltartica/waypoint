//! `/users` — the people, their quota, and their role.
//!
//! Three writes, three guards. `set_quota` reuses `wp-admin`'s budget parser rather than
//! re-deriving it: a limit of `0` is a 400 there for the same reason it is everywhere else
//! ("spend nothing" and "unlimited" are both plausible readings), and a second parser is a
//! second answer. `set_role` and `remove` both count the **other** administrators, because
//! the check that matters is what the deployment looks like after the write.
//!
//! ## Clearing a cap is raw SQL
//!
//! On a nullable `Json` column a plain `null` is not SQL `NULL`: it stores the JSON literal
//! and leaves the cap in force (`AGENTS.md` §11 trap 11). The clear path therefore writes
//! `budget = NULL` and nothing else can.

use std::sync::Arc;

use axum::extract::{Path, State};
use axum::Json;
use serde_json::{json, Value};
use wp_db::models::role::RoleRow;
use wp_db::models::user::UserRow;
use wp_types::permissions::{Permission, WILDCARD};

use crate::error::ApiError;
use crate::routes::admin::gate::{UsersManage, UsersView};
use crate::routes::admin::respond::{invalid, iso, not_found, ok, ok_list, plain, text, Reply};
use crate::state::AppState;

use super::guards::{can_administer, guard_assign_role, guard_delete_user};

#[derive(sqlx::FromRow)]
struct ListRow {
    #[sqlx(flatten)]
    user: UserRow,
    role_ref_id: Option<String>,
    role_name: Option<String>,
    role_label: Option<String>,
    role_permissions: Option<Vec<String>>,
    gateway_key_count: i64,
}

const LIST_SQL: &str = "SELECT u.*, r.id AS role_ref_id, r.name AS role_name, \
    r.label AS role_label, r.permissions AS role_permissions, \
    COALESCE(k.key_count, 0)::int8 AS gateway_key_count \
    FROM users u LEFT JOIN roles r ON r.id = u.role_id \
    LEFT JOIN (SELECT user_id, count(*)::int8 AS key_count FROM gateway_keys GROUP BY user_id) k \
    ON k.user_id = u.id ORDER BY u.created_at ASC";

/// The people, with the two figures that make a quota column mean something.
pub(crate) async fn list(_: UsersView, State(state): State<Arc<AppState>>) -> Reply {
    let rows = sqlx::query_as::<_, ListRow>(LIST_SQL)
        .fetch_all(&state.infra.pool)
        .await?;
    let mut items = Vec::with_capacity(rows.len());
    for row in &rows {
        let role = row.role_ref_id.as_ref().map(|id| {
            let is_wildcard = row
                .role_permissions
                .as_deref()
                .is_some_and(|permissions| permissions.iter().any(|p| p == WILDCARD));
            json!({
                "id": id,
                "name": row.role_name.as_deref().unwrap_or_default(),
                "label": row.role_label.as_deref().unwrap_or_default(),
                "isWildcard": is_wildcard,
            })
        });
        items.push(json!({
            "id": row.user.id,
            "name": row.user.name,
            "email": row.user.email,
            "tenantId": row.user.tenant_id,
            "createdAt": iso(row.user.created_at),
            "role": role,
            "gatewayKeyCount": row.gateway_key_count,
            // Null when no cap is set, which is different from a zero cap.
            "quota": {
                "budget": row.user.budget.value(),
                "rateLimits": row.user.rate_limits.value(),
            },
        }));
    }
    Ok(ok_list(items))
}

/// Set or clear one person's spend cap and rate limits.
pub(crate) async fn set_quota(
    who: UsersManage,
    State(state): State<Arc<AppState>>,
    Path(id): Path<String>,
    Json(body): Json<Value>,
) -> Reply {
    let exists = sqlx::query_scalar::<_, String>("SELECT id FROM users WHERE id = $1")
        .bind(&id)
        .fetch_optional(&state.infra.pool)
        .await?;
    if exists.is_none() {
        return Err(not_found("User"));
    }
    if let Some(raw) = body.get("budget") {
        match wp_admin::budgets::parse_budget(raw).into_result() {
            Ok(Some(_)) => {
                sqlx::query("UPDATE users SET budget = $2::jsonb, updated_at = now() WHERE id = $1")
                    .bind(&id)
                    .bind(raw.clone())
                    .execute(&state.infra.pool)
                    .await?;
            }
            Ok(None) => {
                sqlx::query("UPDATE users SET budget = NULL, updated_at = now() WHERE id = $1")
                    .bind(&id)
                    .execute(&state.infra.pool)
                    .await?;
            }
            Err(err) => return Err(ApiError::from(err)),
        }
    }
    if let Some(raw) = body.get("rateLimits") {
        sqlx::query("UPDATE users SET rate_limits = $2::jsonb, updated_at = now() WHERE id = $1")
            .bind(&id)
            .bind(raw.clone())
            .execute(&state.infra.pool)
            .await?;
    }
    state.admin.budgets.invalidate().await;
    Ok(who.acted(ok(json!({"id": id}))))
}

/// How many **other** users can administer access.
async fn other_administrators(state: &AppState, exclude_user: &str) -> Result<i64, ApiError> {
    Ok(sqlx::query_scalar::<_, i64>(
        "SELECT count(*)::int8 FROM users u JOIN roles r ON r.id = u.role_id \
         WHERE u.id <> $1 AND (r.permissions @> $2 OR r.permissions @> $3 OR r.permissions @> $4)",
    )
    .bind(exclude_user)
    .bind(vec![WILDCARD])
    .bind(vec![Permission::UsersManage.as_str()])
    .bind(vec![Permission::RolesManage.as_str()])
    .fetch_one(&state.infra.pool)
    .await?)
}

/// Assign a role, refusing the assignment that would leave nobody able to manage access.
pub(crate) async fn set_role(
    who: UsersManage,
    State(state): State<Arc<AppState>>,
    Path(id): Path<String>,
    Json(body): Json<Value>,
) -> Reply {
    let role_id = text(&body, "roleId").ok_or_else(|| invalid("VALIDATION_ERROR", "roleId is required"))?;
    let target = sqlx::query_as::<_, UserRow>("SELECT * FROM users WHERE id = $1")
        .bind(&id)
        .fetch_optional(&state.infra.pool)
        .await?
        .ok_or_else(|| not_found("User"))?;
    let role = sqlx::query_as::<_, RoleRow>("SELECT * FROM roles WHERE id = $1")
        .bind(&role_id)
        .fetch_optional(&state.infra.pool)
        .await?
        .ok_or_else(|| not_found("Role"))?;

    let others = other_administrators(&state, &id).await?;
    if let Some(refusal) = guard_assign_role(can_administer(&role.permissions), others) {
        return Err(refusal.into_error());
    }

    sqlx::query("UPDATE users SET role_id = $2, updated_at = now() WHERE id = $1")
        .bind(&target.id)
        .bind(&role.id)
        .execute(&state.infra.pool)
        .await?;
    Ok(who.acted(ok(json!({
        "id": target.id, "email": target.email,
        "role": {"id": role.id, "name": role.name, "label": role.label},
    }))))
}

/// Delete one person. `SELF_DELETE` is decided from the token, before any read.
pub(crate) async fn remove(
    who: UsersManage,
    State(state): State<Arc<AppState>>,
    Path(id): Path<String>,
) -> Reply {
    if let Some(refusal) = guard_delete_user(who.user_id(), &id, true, 1) {
        return Err(refusal.into_error());
    }
    let target = sqlx::query_as::<_, UserRow>("SELECT * FROM users WHERE id = $1")
        .bind(&id)
        .fetch_optional(&state.infra.pool)
        .await?
        .ok_or_else(|| not_found("User"))?;
    let role = sqlx::query_as::<_, RoleRow>("SELECT * FROM roles WHERE id = $1")
        .bind(&target.role_id)
        .fetch_optional(&state.infra.pool)
        .await?;
    let target_can_administer = role
        .as_ref()
        .is_some_and(|role| can_administer(&role.permissions));
    let others = other_administrators(&state, &id).await?;
    if let Some(refusal) = guard_delete_user(who.user_id(), &id, target_can_administer, others) {
        return Err(refusal.into_error());
    }
    sqlx::query("DELETE FROM users WHERE id = $1")
        .bind(&id)
        .execute(&state.infra.pool)
        .await?;
    Ok(who.acted(plain()))
}

#[cfg(test)]
mod tests {
    use super::LIST_SQL;

    /// The people list joins role and grouped gateway-key counts in one statement, keeping
    /// the old ordering and the nullable left-joined role.
    #[test]
    fn list_loads_roles_and_key_counts_in_one_statement() {
        assert!(LIST_SQL.contains("SELECT u.*"), "{LIST_SQL}");
        assert!(LIST_SQL.contains("LEFT JOIN roles r ON r.id = u.role_id"), "{LIST_SQL}");
        assert!(LIST_SQL.contains("gateway_keys GROUP BY user_id"), "{LIST_SQL}");
        assert!(LIST_SQL.contains("AS gateway_key_count"), "{LIST_SQL}");
        assert!(LIST_SQL.contains("ORDER BY u.created_at ASC"), "{LIST_SQL}");
    }
}
