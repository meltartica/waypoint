//! `/knowledge` — the facts and policies the model is handed by keyword.
//!
//! The cheap alternative to putting a corpus in every prompt: entries are selected by keyword
//! and only the matches travel. The retrieval rule is `wp-features`' (`retained_knowledge`),
//! and nothing here re-derives it.
//!
//! ## `scope` is the whole design
//!
//! `private` is this account only. `shared` is readable by **every** account and editable by
//! its author alone — so the list query is the one place in this subtree that is not scoped to
//! `user_id`, and it is scoped to `scope = 'shared'` instead. Edit and delete stay scoped to
//! the owner, and another account's row answers **404, not 403**.
//!
//! ## Blanking a body is a mistake, not a way to clear it
//!
//! `body` is `NOT NULL` and `encrypt("")` is `None`, so an empty body would write nothing and
//! report success. A PATCH that sends an empty body is therefore a **400** naming the fix:
//! delete the entry instead.

use std::sync::Arc;

use axum::extract::{Path, Query, State};
use axum::Json;
use serde::Deserialize;
use serde_json::{json, Value};
use wp_db::models::knowledge::KnowledgeEntryRow;

use crate::routes::admin::gate::Who;
use crate::routes::admin::respond::{created, invalid, iso_opt, not_found, ok, Reply};
use crate::state::AppState;

use super::{cipher, edit_guard};

const MAX_BODY: usize = 20_000;
const SELECT: &str = "SELECT * FROM knowledge_entries \
                      WHERE (($2 OR user_id = $1) OR scope = 'shared') \
                      ORDER BY created_at DESC LIMIT 500";

#[derive(Debug, Deserialize, Default)]
pub(crate) struct ScopeQuery {
    /// `mine` drops the shared entries; anything else includes them.
    scope: Option<String>,
}

/// One row as the page reads it, with the two decisions a reader needs: `mine` (so the UI can
/// hide the edit buttons) and `editable` (the same answer, from the model's own rule).
pub(crate) fn knowledge_json(row: &KnowledgeEntryRow, viewer_id: &str) -> Value {
    let (readable, editable) = row.access_for(viewer_id);
    let body = cipher()
        .ok()
        .and_then(|crypto| crypto.open_safe(&row.body))
        .unwrap_or_default();
    json!({
        "id": row.id,
        "title": row.title,
        "body": body,
        "keywords": row.keywords,
        "scope": row.scope,
        "active": row.active,
        "mine": row.user_id == viewer_id,
        "readable": readable,
        "editable": editable,
        "createdAt": iso_opt(Some(row.created_at)),
        "updatedAt": iso_opt(Some(row.updated_at)),
    })
}

pub(crate) async fn list(
    who: Who,
    State(state): State<Arc<AppState>>,
    Query(query): Query<ScopeQuery>,
) -> Reply {
    let mine_only = query.scope.as_deref() == Some("mine");
    let rows = sqlx::query_as::<_, KnowledgeEntryRow>(SELECT)
        .bind(who.user_id())
        .bind(mine_only)
        .fetch_all(&state.infra.pool)
        .await?;
    Ok(ok(json!({
        "entries": rows
            .iter()
            .map(|row| knowledge_json(row, who.user_id()))
            .collect::<Vec<Value>>(),
        "encryptionAvailable": cipher().is_ok(),
    })))
}

pub(crate) async fn add(
    who: Who,
    State(state): State<Arc<AppState>>,
    Json(body): Json<Value>,
) -> Reply {
    let title = crate::routes::admin::respond::text(&body, "title")
        .ok_or_else(|| invalid("VALIDATION_ERROR", "Give the entry a title."))?;
    let raw = crate::routes::admin::respond::text(&body, "body")
        .ok_or_else(|| invalid("VALIDATION_ERROR", "Write the answer."))?;
    if raw.chars().count() > MAX_BODY {
        return Err(invalid(
            "VALIDATION_ERROR",
            format!("Keep the entry under {MAX_BODY} characters."),
        ));
    }
    let scope = match body.get("scope").and_then(Value::as_str) {
        Some("shared") => wp_db::models::knowledge::SCOPE_SHARED,
        Some("private") | None => wp_db::models::knowledge::SCOPE_PRIVATE,
        Some(other) => {
            return Err(invalid(
                "VALIDATION_ERROR",
                format!("\"{other}\" is not a scope. Use \"private\" or \"shared\"."),
            ))
        }
    };
    let sealed = cipher()?.seal(&raw).map_err(crate::error::ApiError::from)?;
    let row = sqlx::query_as::<_, KnowledgeEntryRow>(
        "INSERT INTO knowledge_entries (id, user_id, title, body, keywords, scope, active, \
         created_at, updated_at) VALUES ($1,$2,$3,$4,$5,$6,$7, now(), now()) RETURNING *",
    )
    .bind(uuid::Uuid::new_v4().to_string())
    .bind(who.user_id())
    .bind(title)
    .bind(sealed)
    .bind(crate::routes::admin::respond::text(&body, "keywords").unwrap_or_default())
    .bind(scope)
    .bind(crate::routes::admin::respond::flag(&body, "active").unwrap_or(true))
    .fetch_one(&state.infra.pool)
    .await?;
    Ok(who.acted(created(knowledge_json(&row, who.user_id()))))
}

pub(crate) async fn edit(
    who: Who,
    State(state): State<Arc<AppState>>,
    Path(id): Path<String>,
    Json(body): Json<Value>,
) -> Reply {
    let existing = sqlx::query_as::<_, KnowledgeEntryRow>(
        "SELECT * FROM knowledge_entries WHERE id = $1",
    )
    .bind(&id)
    .fetch_optional(&state.infra.pool)
    .await?
    .ok_or_else(|| not_found("Knowledge entry"))?;
    // A shared entry is readable by everyone and editable by its author only, and the
    // refusal is a 404 because a 403 would confirm that somebody else's row exists.
    edit_guard(&existing.user_id, who.user_id(), "Knowledge entry")?;

    let sealed = match body.get("body") {
        None => None,
        Some(_) => {
            let raw = crate::routes::admin::respond::text(&body, "body").ok_or_else(|| {
                invalid(
                    "VALIDATION_ERROR",
                    "A knowledge entry needs a body. Delete the entry instead of blanking it.",
                )
            })?;
            Some(cipher()?.seal(&raw).map_err(crate::error::ApiError::from)?)
        }
    };
    let scope = match body.get("scope").and_then(Value::as_str) {
        Some("shared") => Some(wp_db::models::knowledge::SCOPE_SHARED),
        Some("private") => Some(wp_db::models::knowledge::SCOPE_PRIVATE),
        Some(other) => {
            return Err(invalid(
                "VALIDATION_ERROR",
                format!("\"{other}\" is not a scope. Use \"private\" or \"shared\"."),
            ))
        }
        None => None,
    };
    let row = sqlx::query_as::<_, KnowledgeEntryRow>(
        "UPDATE knowledge_entries SET title = COALESCE($3, title), body = COALESCE($4, body), \
         keywords = COALESCE($5, keywords), scope = COALESCE($6, scope), \
         active = COALESCE($7, active), updated_at = now() \
         WHERE id = $1 AND user_id = $2 RETURNING *",
    )
    .bind(&id)
    .bind(who.user_id())
    .bind(crate::routes::admin::respond::text(&body, "title"))
    .bind(sealed)
    .bind(crate::routes::admin::respond::text(&body, "keywords"))
    .bind(scope)
    .bind(crate::routes::admin::respond::flag(&body, "active"))
    .fetch_optional(&state.infra.pool)
    .await?
    .ok_or_else(|| not_found("Knowledge entry"))?;
    Ok(who.acted(ok(knowledge_json(&row, who.user_id()))))
}

pub(crate) async fn remove(
    who: Who,
    State(state): State<Arc<AppState>>,
    Path(id): Path<String>,
) -> Reply {
    let affected = sqlx::query("DELETE FROM knowledge_entries WHERE id = $1 AND user_id = $2")
        .bind(&id)
        .bind(who.user_id())
        .execute(&state.infra.pool)
        .await?
        .rows_affected();
    if affected == 0 {
        return Err(not_found("Knowledge entry"));
    }
    Ok(who.acted(crate::routes::admin::respond::plain()))
}

#[cfg(test)]
mod tests {
    use super::*;
    use wp_db::models::knowledge::{SCOPE_PRIVATE, SCOPE_SHARED};

    fn entry(owner: &str, scope: &str) -> KnowledgeEntryRow {
        KnowledgeEntryRow {
            id: "k1".into(),
            user_id: owner.into(),
            title: "Refund policy".into(),
            body: "v1:aa:bb:cc".into(),
            keywords: "refund".into(),
            scope: scope.into(),
            active: true,
            created_at: chrono::DateTime::from_timestamp(0, 0).expect("epoch").naive_utc(),
            updated_at: chrono::DateTime::from_timestamp(0, 0).expect("epoch").naive_utc(),
        }
    }

    /// **Invariant: a shared entry is readable by every account and editable by nobody else.**
    /// The projection carries both answers apart, because a caller that folds them into one
    /// boolean either hides shared entries from the people they were published to, or lets
    /// anyone rewrite them.
    #[test]
    fn a_shared_entry_is_readable_by_everyone_and_editable_by_its_author_only() {
        let shared = knowledge_json(&entry("owner", SCOPE_SHARED), "stranger");
        assert_eq!(shared["readable"], json!(true));
        assert_eq!(shared["editable"], json!(false));
        assert_eq!(shared["mine"], json!(false));

        let mine = knowledge_json(&entry("owner", SCOPE_PRIVATE), "owner");
        assert_eq!(mine["readable"], json!(true));
        assert_eq!(mine["editable"], json!(true));
        assert_eq!(mine["mine"], json!(true));

        // A private entry is invisible to another account, in the projection and in the write
        // guard alike — and the write guard's refusal is a 404.
        let hidden = knowledge_json(&entry("owner", SCOPE_PRIVATE), "stranger");
        assert_eq!(hidden["readable"], json!(false));
        assert_eq!(
            edit_guard("owner", "stranger", "Knowledge entry").expect_err("not mine").status(),
            404
        );
    }
}
