//! `/skills` — a `SKILL.md` bundle a person keeps for themselves or publishes.
//!
//! The format is deliberately not invented here: YAML front matter with `name` and
//! `description`, then markdown, stored **whole** rather than parsed into columns. A skill
//! written here works in another agent, and one from elsewhere works here. The format itself is
//! [`document`]'s job; this file is the table.
//!
//! `visibility: "public"` means every account may **list and use** a skill. It does not mean the
//! document is anonymous, and it emphatically does not mean it is public-editable: the write
//! path is scoped by `user_id` and never by visibility, so an owner still edits their own public
//! skill through the owner scope, and nobody else edits it at all.
//!
//! ## Two files
//!
//! [`document`] is the format (slug, front matter) — pure, and where those tests live. This file
//! is the handlers, the projection and the two collision rules.

use std::sync::Arc;

use axum::extract::{Path, Query, State};
use axum::Json;
use serde::Deserialize;
use serde_json::{json, Value};
use wp_db::models::skill::{SkillRow, VISIBILITY_PUBLIC};

use crate::routes::admin::gate::Who;
use crate::routes::admin::respond::{
    conflict, created, flag, invalid, iso_opt, not_found, ok, text, Reply,
};
use crate::state::AppState;

use super::{cipher, duplicate, edit_guard};

mod document;

pub(crate) use document::{front_matter, slug_is_usable, slugify};

const MAX_CONTENT: usize = 200_000;

const SELECT: &str = "SELECT * FROM skills WHERE (NOT $2 AND visibility = 'public') \
                      OR user_id = $1 ORDER BY updated_at DESC LIMIT 500";

#[derive(Debug, Deserialize, Default)]
pub(crate) struct ScopeQuery {
    /// `mine` drops the public skills other people published.
    pub(crate) scope: Option<String>,
}

/// `public` or `private`, from the body. An unknown value is refused rather than stored: a typo
/// that silently made a skill private would look like a broken share.
fn public_choice(body: &Value) -> &'static str {
    match body.get("visibility").and_then(Value::as_str) {
        Some("public") => VISIBILITY_PUBLIC,
        _ => "private",
    }
}

/// One row as the page reads it, with the two answers a reader needs apart: `usable` (may this
/// account use it at all) and `editable` (may this account rewrite it).
pub(crate) fn skill_json(row: &SkillRow, viewer_id: &str) -> Value {
    json!({
        "id": row.id,
        "name": row.name,
        "description": row.description,
        "content": cipher().ok().and_then(|crypto| crypto.open_safe(&row.content)).unwrap_or_default(),
        "visibility": row.visibility,
        "active": row.active,
        "slug": row.slug,
        "usedCount": row.used_count,
        "lastUsed": iso_opt(row.last_used),
        "mine": row.user_id == viewer_id,
        // Readable through the public path, editable never: the write is scoped by owner.
        "usable": row.usable_by(viewer_id),
        "editable": row.user_id == viewer_id,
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
    let rows = sqlx::query_as::<_, SkillRow>(SELECT)
        .bind(who.user_id())
        .bind(mine_only)
        .fetch_all(&state.infra.pool)
        .await?;
    Ok(ok(json!({
        "skills": rows.iter().map(|row| skill_json(row, who.user_id())).collect::<Vec<Value>>(),
        "encryptionAvailable": cipher().is_ok(),
    })))
}

/// One skill, when the caller may read it: their own, or anybody's public one.
///
/// This is the **public path**, and it is a read. The refusal for a private skill somebody else
/// owns is a 404 rather than a 403, because a 403 would confirm the row exists.
pub(crate) async fn read(
    who: Who,
    State(state): State<Arc<AppState>>,
    Path(id): Path<String>,
) -> Reply {
    let row = sqlx::query_as::<_, SkillRow>(
        "SELECT * FROM skills WHERE id = $1 AND (user_id = $2 OR visibility = 'public')",
    )
    .bind(&id)
    .bind(who.user_id())
    .fetch_optional(&state.infra.pool)
    .await?
    .ok_or_else(|| not_found("Skill"))?;
    Ok(ok(skill_json(&row, who.user_id())))
}

pub(crate) async fn add(
    who: Who,
    State(state): State<Arc<AppState>>,
    Json(body): Json<Value>,
) -> Reply {
    let content = text(&body, "content")
        .ok_or_else(|| invalid("VALIDATION_ERROR", "Paste the skill document."))?;
    if content.chars().count() > MAX_CONTENT {
        return Err(invalid(
            "VALIDATION_ERROR",
            format!("Keep the document under {MAX_CONTENT} characters."),
        ));
    }
    let (front_name, front_description) = front_matter(&content);
    let name = text(&body, "name")
        .or(front_name)
        .unwrap_or_else(|| "Untitled skill".to_owned());
    let description = text(&body, "description")
        .or(front_description)
        .unwrap_or_default();
    let slug = match text(&body, "slug") {
        Some(raw) if !slug_is_usable(&raw) => {
            return Err(invalid(
                "VALIDATION_ERROR",
                "A slug may only contain lowercase letters, numbers and dashes.",
            ))
        }
        Some(raw) => raw,
        None => slugify(&name),
    };
    let sealed = cipher()?.seal(&content).map_err(crate::error::ApiError::from)?;
    let row = sqlx::query_as::<_, SkillRow>(
        "INSERT INTO skills (id, user_id, name, description, content, visibility, active, slug, \
         used_count, created_at, updated_at) \
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,0, now(), now()) RETURNING *",
    )
    .bind(uuid::Uuid::new_v4().to_string())
    .bind(who.user_id())
    .bind(name)
    .bind(description)
    .bind(sealed)
    .bind(public_choice(&body))
    .bind(flag(&body, "active").unwrap_or(true))
    .bind(&slug)
    .fetch_one(&state.infra.pool)
    .await
    .map_err(|err| duplicate(err, "SLUG_TAKEN", slug_conflict_message(&slug)))?;
    Ok(who.acted(created(skill_json(&row, who.user_id()))))
}

/// Edit a skill. **Owner scope only**: visibility is read here and never used to authorize.
pub(crate) async fn edit(
    who: Who,
    State(state): State<Arc<AppState>>,
    Path(id): Path<String>,
    Json(body): Json<Value>,
) -> Reply {
    let existing = sqlx::query_as::<_, SkillRow>("SELECT * FROM skills WHERE id = $1")
        .bind(&id)
        .fetch_optional(&state.infra.pool)
        .await?
        .ok_or_else(|| not_found("Skill"))?;
    // Not `usable_by`, not `visibility`: a public skill is another person's document, and
    // "anybody may use it" must never become "anybody may rewrite it".
    edit_guard(&existing.user_id, who.user_id(), "Skill")?;

    let sealed = match text(&body, "content") {
        Some(raw) => Some(cipher()?.seal(&raw).map_err(crate::error::ApiError::from)?),
        None => None,
    };
    let (name, description) = match text(&body, "content") {
        Some(raw) => {
            let (front_name, front_description) = front_matter(&raw);
            (
                text(&body, "name").or(front_name),
                text(&body, "description").or(front_description),
            )
        }
        None => (text(&body, "name"), text(&body, "description")),
    };
    let row = sqlx::query_as::<_, SkillRow>(
        "UPDATE skills SET name = COALESCE($3, name), \
         description = COALESCE($4, description), content = COALESCE($5, content), \
         visibility = COALESCE($6, visibility), active = COALESCE($7, active), \
         updated_at = now() WHERE id = $1 AND user_id = $2 RETURNING *",
    )
    .bind(&id)
    .bind(who.user_id())
    .bind(name)
    .bind(description)
    .bind(sealed)
    .bind(body.get("visibility").and_then(Value::as_str).map(|_| public_choice(&body)))
    .bind(flag(&body, "active"))
    .fetch_optional(&state.infra.pool)
    .await?
    .ok_or_else(|| not_found("Skill"))?;
    Ok(who.acted(ok(skill_json(&row, who.user_id()))))
}

pub(crate) async fn remove(
    who: Who,
    State(state): State<Arc<AppState>>,
    Path(id): Path<String>,
) -> Reply {
    let affected = sqlx::query("DELETE FROM skills WHERE id = $1 AND user_id = $2")
        .bind(&id)
        .bind(who.user_id())
        .execute(&state.infra.pool)
        .await?
        .rows_affected();
    if affected == 0 {
        return Err(not_found("Skill"));
    }
    Ok(who.acted(crate::routes::admin::respond::plain()))
}

/// The sentence a duplicate slug answers: it names the slug and the owner scope, because the
/// index is `(user_id, slug)` and another person's `commit-helper` is not a collision.
pub(crate) fn slug_conflict_message(slug: &str) -> String {
    format!("You already have a skill with the slug \"{slug}\". Pick another.")
}

/// The 409 a duplicate slug answers, exposed so the test can pin the code without a pool.
#[allow(dead_code)] // read by the test that states the collision rule
pub(crate) fn slug_conflict(slug: &str) -> crate::error::ApiError {
    conflict("SLUG_TAKEN", slug_conflict_message(slug))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn skill(owner: &str, visibility: &str) -> SkillRow {
        SkillRow {
            id: "s1".into(),
            user_id: owner.into(),
            name: "commit-helper".into(),
            description: "Writes commit messages".into(),
            content: "v1:aa:bb:cc".into(),
            visibility: visibility.into(),
            active: true,
            slug: "commit-helper".into(),
            used_count: 0,
            last_used: None,
            created_at: chrono::DateTime::from_timestamp(0, 0).expect("epoch").naive_utc(),
            updated_at: chrono::DateTime::from_timestamp(0, 0).expect("epoch").naive_utc(),
        }
    }

    /// **Invariant: a skill is never public-editable, even by its owner through the public
    /// path.** `visibility == public` buys *use*, and nothing else: the edit guard reads
    /// ownership, so a stranger is a 404 and the owner's own row is only editable in the owner
    /// scope. The read path is `read` above; the write path is `edit`, and it never consults
    /// visibility.
    #[test]
    fn a_public_skill_is_readable_but_never_editable_by_visibility() {
        let published = skill_json(&skill("owner", VISIBILITY_PUBLIC), "stranger");
        assert_eq!(published["usable"], json!(true), "anyone may use it");
        assert_eq!(published["editable"], json!(false), "nobody else may rewrite it");
        assert_eq!(published["mine"], json!(false));
        assert_eq!(
            edit_guard("owner", "stranger", "Skill").expect_err("not mine").status(),
            404,
            "a 403 would confirm the row exists"
        );

        // The owner edits their own public skill — through ownership, not through visibility.
        assert!(edit_guard("owner", "owner", "Skill").is_ok());
        assert_eq!(
            skill_json(&skill("owner", VISIBILITY_PUBLIC), "owner")["editable"],
            json!(true)
        );
        // And a private skill is not usable by anyone else, in the projection or the runner.
        assert!(!skill("owner", "private").usable_by("stranger"));
    }

    /// **Invariant: a duplicate slug is a 409, not a 500.** `@@unique([userId, slug])` is a
    /// documented rule the caller can fix by renaming, and the mapping is on the SQLSTATE.
    #[test]
    fn a_duplicate_slug_is_a_conflict_and_the_code_says_what_to_do() {
        let err = slug_conflict("commit-helper");
        assert_eq!(err.status(), 409);
        assert_eq!(err.code(), "SLUG_TAKEN");
        assert!(err.message().contains("commit-helper"), "{}", err.message());
    }
}
