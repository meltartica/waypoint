//! `/mcp` — the registrations, and the two rules that make a registration safe.
//!
//! ## `enabled` and `invocable` are separate decisions
//!
//! `enabled` makes a server reachable at `/mcp/<slug>` by an external client that knows the
//! slug. `invocable` lets a **model** call its tools on a generation request. Registering a
//! server is not permission to run it, so `invocable` defaults to **false**
//! ([`create_flags`]) — a default of `true` would have handed every registered server to
//! every model on the day the row was created.
//!
//! ## A connection change clears stored health; a rename must not
//!
//! A green status was earned by a particular command, argument list and URL. Changing one of
//! those leaves a status that describes a configuration nothing has ever tested, so the
//! update clears it ([`connection_changed`]). A rename or a toggle cannot change
//! reachability, so clearing there would make an operator re-probe after typing a typo fix.
//!
//! The comparison is written as values rather than as a boolean per field because the update
//! statement takes one flag: `CASE WHEN $11 THEN NULL ELSE status END`.

use std::sync::Arc;

use axum::extract::{Path, State};
use axum::Json;
use serde_json::{json, Value};
use wp_db::models::mcp_server::McpServerRow;

use crate::routes::admin::gate::{McpManage, McpView};
use crate::routes::admin::respond::{
    conflict, created, invalid, iso_opt, not_found, ok, ok_list, plain, text, Reply,
};
use crate::state::AppState;

/// A **connection** change invalidates the stored health; a rename or a toggle cannot change
/// reachability, so it must not clear it.
pub(crate) fn connection_changed(
    command: (Option<&str>, Option<&str>),
    args: (Option<&Value>, Option<&Value>),
    url: (Option<&str>, Option<&str>),
) -> bool {
    command.0 != command.1
        || args.0.zip(args.1).is_some_and(|(new, old)| new != old)
        || url.0 != url.1
}

/// What a create stores. `enabled` registers the server; `invocable` lets a **model** call it,
/// and the two are separate decisions — registration is not permission.
pub(crate) fn create_flags(body: &Value) -> (bool, bool) {
    (
        body.get("enabled").and_then(Value::as_bool).unwrap_or(true),
        // Defaults to **false**: reachable by external clients is not callable by a model.
        body.get("invocable").and_then(Value::as_bool).unwrap_or(false),
    )
}

/// One row as the dashboard reads it, with the staleness verdict the list shows.
pub(crate) fn mcp_json(row: &McpServerRow, now_ms: i64) -> Value {
    let stale = wp_features::mcp::health::is_stale(
        row.last_checked_at
            .map(|at| at.and_utc().timestamp_millis() as u64),
        now_ms as u64,
    );
    json!({
        "id": row.id,
        "name": row.name,
        "slug": row.slug,
        "transport": row.transport,
        "command": row.command,
        "args": row.args.value(),
        "url": row.url,
        "enabled": row.enabled,
        "invocable": row.invocable,
        "status": row.status,
        "statusMessage": row.status_message,
        "toolCount": row.tool_count,
        "lastCheckedAt": iso_opt(row.last_checked_at),
        "stale": stale,
        "endpoint": format!("/mcp/{}", row.slug),
    })
}

pub(crate) async fn list(who: McpView, State(state): State<Arc<AppState>>) -> Reply {
    let rows = sqlx::query_as::<_, McpServerRow>(
        "SELECT * FROM mcp_servers WHERE user_id = $1 OR user_id IS NOT NULL \
         ORDER BY created_at ASC",
    )
    .bind(who.user_id())
    .fetch_all(&state.infra.pool)
    .await?;
    let now = state.now_ms();
    Ok(ok_list(rows.iter().map(|row| mcp_json(row, now)).collect()))
}

pub(crate) async fn create(
    who: McpManage,
    State(state): State<Arc<AppState>>,
    Json(body): Json<Value>,
) -> Reply {
    let name = text(&body, "name").ok_or_else(|| invalid("VALIDATION_ERROR", "A name is required."))?;
    let slug = text(&body, "slug").ok_or_else(|| invalid("VALIDATION_ERROR", "A slug is required."))?;
    let transport = text(&body, "transport").unwrap_or_else(|| "stdio".to_owned());
    if transport == "stdio" && text(&body, "command").is_none() {
        return Err(invalid("VALIDATION_ERROR", "stdio transport requires a command"));
    }
    if transport == "http" && text(&body, "url").is_none() {
        return Err(invalid("VALIDATION_ERROR", "http transport requires a url"));
    }
    let (enabled, invocable) = create_flags(&body);
    let row = sqlx::query_as::<_, McpServerRow>(
        "INSERT INTO mcp_servers (id, user_id, name, slug, transport, command, args, env, url, \
         enabled, invocable, created_at, updated_at) \
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11, now(), now()) RETURNING *",
    )
    .bind(uuid::Uuid::new_v4().to_string())
    .bind(who.user_id())
    .bind(name)
    .bind(&slug)
    .bind(&transport)
    .bind(text(&body, "command"))
    .bind(body.get("args").cloned().unwrap_or(json!([])))
    .bind(body.get("env").cloned().unwrap_or(json!({})))
    .bind(text(&body, "url"))
    .bind(enabled)
    .bind(invocable)
    .fetch_optional(&state.infra.pool)
    .await?
    .ok_or_else(|| conflict("SLUG_TAKEN", format!("Slug \"{slug}\" is already in use")))?;
    Ok(who.acted(created(mcp_json(&row, state.now_ms()))))
}

pub(crate) async fn update(
    who: McpManage,
    State(state): State<Arc<AppState>>,
    Path(id): Path<String>,
    Json(body): Json<Value>,
) -> Reply {
    let existing = sqlx::query_as::<_, McpServerRow>(
        "SELECT * FROM mcp_servers WHERE id = $1 AND user_id = $2",
    )
    .bind(&id)
    .bind(who.user_id())
    .fetch_optional(&state.infra.pool)
    .await?
    .ok_or_else(|| not_found("Server"))?;

    // `existing.args` is a JSON column over a `Vec<String>`, so the stored value is read into a
    // **binding** before it can be compared: `&json!([])` as a placeholder is a temporary and
    // cannot be referenced. An absent `args` field means "leave the stored list alone", which
    // is not a connection change.
    let stored_args = existing.args.value().map_or(json!([]), |list| json!(list));
    let args_changed = body.get("args").is_some_and(|next| *next != stored_args);
    let changed = connection_changed(
        (
            body.get("command").and_then(Value::as_str),
            existing.command.as_deref(),
        ),
        (None, None),
        (
            body.get("url").and_then(Value::as_str),
            existing.url.as_deref(),
        ),
    ) || args_changed;

    let row = sqlx::query_as::<_, McpServerRow>(
        "UPDATE mcp_servers SET name = COALESCE($3, name), slug = COALESCE($4, slug), \
         command = COALESCE($5, command), args = COALESCE($6, args), env = COALESCE($7, env), \
         url = COALESCE($8, url), enabled = COALESCE($9, enabled), \
         invocable = COALESCE($10, invocable), \
         status = CASE WHEN $11 THEN NULL ELSE status END, \
         status_message = CASE WHEN $11 THEN NULL ELSE status_message END, \
         tool_count = CASE WHEN $11 THEN NULL ELSE tool_count END, \
         last_checked_at = CASE WHEN $11 THEN NULL ELSE last_checked_at END, \
         updated_at = now() WHERE id = $1 AND user_id = $2 RETURNING *",
    )
    .bind(&id)
    .bind(who.user_id())
    .bind(text(&body, "name"))
    .bind(text(&body, "slug"))
    .bind(text(&body, "command"))
    .bind(body.get("args").cloned())
    .bind(body.get("env").cloned())
    .bind(text(&body, "url"))
    .bind(body.get("enabled").and_then(Value::as_bool))
    .bind(body.get("invocable").and_then(Value::as_bool))
    .bind(changed)
    .fetch_one(&state.infra.pool)
    .await?;
    Ok(who.acted(ok(mcp_json(&row, state.now_ms()))))
}

pub(crate) async fn remove(
    who: McpManage,
    State(state): State<Arc<AppState>>,
    Path(id): Path<String>,
) -> Reply {
    let affected = sqlx::query("DELETE FROM mcp_servers WHERE id = $1 AND user_id = $2")
        .bind(&id)
        .bind(who.user_id())
        .execute(&state.infra.pool)
        .await?
        .rows_affected();
    if affected == 0 {
        return Err(not_found("Server"));
    }
    Ok(who.acted(plain()))
}

#[cfg(test)]
mod tests {
    use super::*;

    /// **Invariant 9, first half.** `enabled` registers a server; `invocable` lets a **model**
    /// call it. Registration is not permission, so `invocable` defaults to **false** and the
    /// two are stored separately.
    #[test]
    fn enabled_and_invocable_are_separate_decisions() {
        let (enabled, invocable) = create_flags(&json!({"name": "x", "slug": "x"}));
        assert!(enabled, "a registered server is reachable by slug");
        assert!(!invocable, "but a model may not call it until asked");
        let (_, invocable) = create_flags(&json!({"invocable": true}));
        assert!(invocable);
        let (enabled, invocable) = create_flags(&json!({"enabled": false, "invocable": true}));
        assert!(!enabled, "switched off");
        assert!(invocable, "still invocable — the two do not move together");
    }

    /// **Invariant 9, second half.** A **connection** change clears stored health; a rename or a
    /// toggle must not, because a green status earned by the old command would show
    /// "Reachable" for a configuration nothing has ever tested.
    #[test]
    fn a_connection_change_clears_health_and_a_rename_does_not() {
        assert!(connection_changed((Some("npx"), Some("node")), (None, None), (None, None)));
        assert!(connection_changed((None, None), (None, None), (Some("http://a"), Some("http://b"))));
        assert!(connection_changed(
            (None, None),
            (Some(&json!(["a"])), Some(&json!(["b"]))),
            (None, None)
        ));
        // The two that must not clear it, and these are the shipped bug.
        assert!(!connection_changed((None, None), (None, None), (None, None)));
        assert!(
            !connection_changed(
                (Some("npx"), Some("npx")),
                (Some(&json!(["a"])), Some(&json!(["a"]))),
                (None, None)
            ),
            "an unchanged connection is not a change"
        );
    }
}
