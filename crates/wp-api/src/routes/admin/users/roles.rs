//! `/users/roles` — the role table and the three guards around it.
//!
//! A role is `name` (unique, stable), `label` (what the UI shows), and a permission list.
//! `system` marks the three seeded roles: they are editable but not deletable, because
//! deleting one is how a deployment loses the role its own administrators hold.
//!
//! The write path checks the guards **before** the statement, and the guard for an edit
//! counts the *other* roles that can manage roles — a check that only looked at the role
//! being edited would let the last one drop the permission and report success.

use std::sync::Arc;

use axum::extract::{Path, State};
use axum::Json;
use serde_json::{json, Value};
use wp_db::models::role::RoleRow;
use wp_types::permissions::{Permission, WILDCARD};

use crate::error::ApiError;
use crate::routes::admin::gate::{RolesManage, UsersView};
use crate::routes::admin::respond::{created, invalid, not_found, ok, plain, text, Reply};
use crate::state::AppState;

use super::guards::{
    can_manage_roles, checked_permissions, guard_delete_role, guard_edit_role,
};

/// One role, with the figure that makes its `userCount` mean something.
pub(crate) fn role_json(row: &RoleRow, holders: i64) -> Value {
    json!({
        "id": row.id,
        "name": row.name,
        "label": row.label,
        "description": row.description,
        "permissions": row.permissions,
        "isWildcard": row.is_wildcard(),
        "system": row.system,
        "userCount": holders,
    })
}

/// How many users hold one role.
async fn holders(state: &AppState, role_id: &str) -> Result<i64, ApiError> {
    Ok(sqlx::query_scalar::<_, i64>("SELECT count(*)::int8 FROM users WHERE role_id = $1")
        .bind(role_id)
        .fetch_one(&state.infra.pool)
        .await?)
}

/// The permission catalog and the role templates, so the editor can explain itself.
///
/// Both travel with the role list rather than from a second endpoint because the
/// editor cannot render a single checkbox without them: a role row stores bare keys,
/// and a key with no label is a permission nobody can be told about. Sending them
/// together also means the two cannot arrive out of step.
///
/// The web reads `roleData.catalog.permissions` and keys the templates by `id`, so
/// these field names are the contract (`packages/types/src/permissions.ts`).
pub(crate) fn catalog_json() -> Value {
    let permissions: Vec<Value> = wp_types::PERMISSION_DEFS
        .iter()
        .map(|def| {
            json!({
                "key": def.key,
                "label": def.label,
                "description": def.description,
                "group": def.group.as_str(),
            })
        })
        .collect();
    let templates: Vec<Value> = wp_types::ROLE_TEMPLATES
        .iter()
        .map(|template| {
            json!({
                "id": template.id,
                "label": template.label,
                "description": template.description,
                "permissions": template.permissions,
            })
        })
        .collect();
    json!({ "permissions": permissions, "templates": templates })
}

#[derive(sqlx::FromRow)]
struct ListRow {
    #[sqlx(flatten)]
    row: RoleRow,
    holder_count: i64,
}

const LIST_SQL: &str = "SELECT r.*, COALESCE(h.holder_count, 0)::int8 AS holder_count \
    FROM roles r LEFT JOIN (SELECT role_id, count(*)::int8 AS holder_count \
    FROM users GROUP BY role_id) h ON h.role_id = r.id \
    ORDER BY r.system DESC, r.name ASC";

/// The role table.
///
/// Gated on `users.view`, which is what the route table declares: listing the roles a user may
/// be given is part of reading the user list, and the *write* gates are `roles.manage`.
///
/// The answer is an object, not an array: `data.roles` plus `data.catalog`. It was an
/// array once, and the page crashed on `catalog.permissions` — a shape the compiler
/// cannot check and the route test could not see, because both were written from the
/// same wrong idea.
pub(crate) async fn list(_: UsersView, State(state): State<Arc<AppState>>) -> Reply {
    let rows = sqlx::query_as::<_, ListRow>(LIST_SQL)
        .fetch_all(&state.infra.pool)
        .await?;
    let mut items = Vec::with_capacity(rows.len());
    for row in &rows {
        items.push(role_json(&row.row, row.holder_count));
    }
    Ok(ok(json!({ "roles": items, "catalog": catalog_json() })))
}

pub(crate) async fn add(
    who: RolesManage,
    State(state): State<Arc<AppState>>,
    Json(body): Json<Value>,
) -> Reply {
    let name = text(&body, "name")
        .ok_or_else(|| invalid("VALIDATION_ERROR", "A role needs a name."))?;
    let label = text(&body, "label").unwrap_or_else(|| name.clone());
    let permissions = checked_permissions(body.get("permissions").unwrap_or(&json!([])))?;
    let row = sqlx::query_as::<_, RoleRow>(
        "INSERT INTO roles (id, name, label, description, permissions, system, created_at, updated_at) \
         VALUES ($1,$2,$3,$4,$5,false, now(), now()) RETURNING *",
    )
    .bind(uuid::Uuid::new_v4().to_string())
    .bind(&name)
    .bind(label)
    .bind(text(&body, "description"))
    .bind(&permissions)
    .fetch_one(&state.infra.pool)
    .await?;
    Ok(who.acted(created(role_json(&row, 0))))
}

pub(crate) async fn edit(
    who: RolesManage,
    State(state): State<Arc<AppState>>,
    Path(id): Path<String>,
    Json(body): Json<Value>,
) -> Reply {
    let existing = sqlx::query_as::<_, RoleRow>("SELECT * FROM roles WHERE id = $1")
        .bind(&id)
        .fetch_optional(&state.infra.pool)
        .await?
        .ok_or_else(|| not_found("Role"))?;

    let permissions = match body.get("permissions") {
        Some(raw) => checked_permissions(raw)?,
        None => existing.permissions.clone(),
    };
    if body.get("permissions").is_some() {
        // Across **every other** role: a role whose removal of the permission leaves nobody
        // able to grant it again is refused.
        let others = sqlx::query_scalar::<_, i64>(
            "SELECT count(*)::int8 FROM roles WHERE id <> $1 \
             AND (permissions @> $2 OR permissions @> $3)",
        )
        .bind(&id)
        .bind(vec![WILDCARD])
        .bind(vec![Permission::RolesManage.as_str()])
        .fetch_one(&state.infra.pool)
        .await?;
        if let Some(refusal) = guard_edit_role(can_manage_roles(&permissions), others) {
            return Err(refusal.into_error());
        }
    }

    let row = sqlx::query_as::<_, RoleRow>(
        "UPDATE roles SET label = COALESCE($2, label), description = COALESCE($3, description), \
         permissions = $4, updated_at = now() WHERE id = $1 RETURNING *",
    )
    .bind(&id)
    .bind(text(&body, "label"))
    .bind(text(&body, "description"))
    .bind(&permissions)
    .fetch_one(&state.infra.pool)
    .await?;
    let holders = holders(&state, &id).await?;
    Ok(who.acted(ok(role_json(&row, holders))))
}

pub(crate) async fn remove(
    who: RolesManage,
    State(state): State<Arc<AppState>>,
    Path(id): Path<String>,
) -> Reply {
    let role = sqlx::query_as::<_, RoleRow>("SELECT * FROM roles WHERE id = $1")
        .bind(&id)
        .fetch_optional(&state.infra.pool)
        .await?
        .ok_or_else(|| not_found("Role"))?;
    if let Some(refusal) = guard_delete_role(role.system, holders(&state, &id).await?) {
        return Err(refusal.into_error());
    }
    sqlx::query("DELETE FROM roles WHERE id = $1")
        .bind(&id)
        .execute(&state.infra.pool)
        .await?;
    Ok(who.acted(plain()))
}

#[cfg(test)]
mod tests;
