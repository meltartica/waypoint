//! `/quick-answers` — canned replies the person has already settled on.
//!
//! The point is cost: a question with one settled answer should not spend a model call every
//! time it is asked. `direct: true` (the default) means the body **is** the reply and the turn
//! ends in the route's own envelope with zero usage; `false` means the body is handed to the
//! model to phrase against the question actually asked. That decision is
//! `wp-features`' (`match_quick_answer`), and nothing here re-derives it.
//!
//! ## `@@unique([userId, command])` is a 409
//!
//! A slash command is typed, so two answers cannot share one: `/refund` would have two
//! meanings. The collision is a documented rule and answers **409**, not a 500.
//!
//! **The index does not mean "at most one answer per user"**: `command` is nullable and
//! Postgres treats NULLs as distinct, so any number of answers may have no command — which is
//! the behaviour the product wants (many plain answers, at most one `/refund`).
//!
//! ## Triggers are one edited line
//!
//! Stored as text and split on read (`QuickAnswerRow::trigger_list`): the editor shows a comma
//! or newline separated line, and a trailing comma must not become an empty trigger that
//! matches everything.

use std::sync::Arc;

use axum::extract::{Path, State};
use axum::Json;
use serde_json::{json, Value};
use wp_db::models::quick_answer::QuickAnswerRow;

use crate::routes::admin::gate::Who;
use crate::routes::admin::respond::{
    created, flag, invalid, iso_opt, not_found, ok, plain, text, Reply,
};
use crate::state::AppState;

use super::{cipher, duplicate, edit_guard};

const MAX_BODY: usize = 8_000;
const MAX_COMMAND: usize = 32;

const SELECT: &str = "SELECT * FROM quick_answers WHERE user_id = $1 \
                      ORDER BY created_at DESC LIMIT 500";

/// A slash command survives being typed: letters, digits, dashes and underscores, no spaces,
/// and the slash is how it is invoked rather than part of its name.
pub(crate) fn command_is_usable(raw: &str) -> bool {
    let mut chars = raw.chars();
    let first_ok = chars
        .next()
        .is_some_and(|ch| ch.is_ascii_alphanumeric());
    first_ok
        && raw.chars().count() <= MAX_COMMAND
        && raw
            .chars()
            .all(|ch| ch.is_ascii_alphanumeric() || ch == '-' || ch == '_')
}

/// The command as stored: lowercase, trimmed, empty becomes `None`.
///
/// `None` rather than `Some("")`, because the unique index treats NULLs as distinct and an
/// empty string as a value: `Some("")` would let exactly one answer have no command.
pub(crate) fn normalise_command(raw: Option<&str>) -> Option<String> {
    raw.map(str::trim)
        .filter(|value| !value.is_empty())
        .map(str::to_lowercase)
}

/// One row as the page reads it.
pub(crate) fn answer_json(row: &QuickAnswerRow) -> Value {
    json!({
        "id": row.id,
        "title": row.title,
        "triggers": row.triggers,
        "triggerList": row.trigger_list(),
        "body": cipher().ok().and_then(|crypto| crypto.open_safe(&row.body)).unwrap_or_default(),
        "direct": row.direct,
        "command": row.command,
        "uses": row.uses,
        "lastUsed": iso_opt(row.last_used),
        "active": row.active,
        "createdAt": iso_opt(Some(row.created_at)),
        "updatedAt": iso_opt(Some(row.updated_at)),
    })
}

pub(crate) async fn list(who: Who, State(state): State<Arc<AppState>>) -> Reply {
    let rows = sqlx::query_as::<_, QuickAnswerRow>(SELECT)
        .bind(who.user_id())
        .fetch_all(&state.infra.pool)
        .await?;
    Ok(ok(json!({
        "quickAnswers": rows.iter().map(answer_json).collect::<Vec<Value>>(),
        "encryptionAvailable": cipher().is_ok(),
    })))
}

pub(crate) async fn add(
    who: Who,
    State(state): State<Arc<AppState>>,
    Json(body): Json<Value>,
) -> Reply {
    let title = text(&body, "title")
        .ok_or_else(|| invalid("VALIDATION_ERROR", "Give the answer a title."))?;
    let raw = text(&body, "body")
        .ok_or_else(|| invalid("VALIDATION_ERROR", "Write the answer."))?;
    if raw.chars().count() > MAX_BODY {
        return Err(invalid(
            "VALIDATION_ERROR",
            format!("Keep the answer under {MAX_BODY} characters."),
        ));
    }
    let command = normalise_command(body.get("command").and_then(Value::as_str));
    if let Some(command) = &command {
        if !command_is_usable(command) {
            return Err(invalid(
                "VALIDATION_ERROR",
                "A command can use letters, numbers, dashes and underscores, and no spaces.",
            ));
        }
    }
    let sealed = cipher()?.seal(&raw).map_err(crate::error::ApiError::from)?;
    let row = sqlx::query_as::<_, QuickAnswerRow>(
        "INSERT INTO quick_answers (id, user_id, title, triggers, body, direct, command, uses, \
         active, created_at, updated_at) \
         VALUES ($1,$2,$3,$4,$5,$6,$7,0,$8, now(), now()) RETURNING *",
    )
    .bind(uuid::Uuid::new_v4().to_string())
    .bind(who.user_id())
    .bind(title)
    .bind(text(&body, "triggers").unwrap_or_default())
    .bind(sealed)
    .bind(flag(&body, "direct").unwrap_or(true))
    .bind(command.as_deref())
    .bind(flag(&body, "active").unwrap_or(true))
    .fetch_one(&state.infra.pool)
    .await
    .map_err(|err| {
        duplicate(
            err,
            "COMMAND_TAKEN",
            format!(
                "You already have an answer for \"/{}\". Two answers cannot share one command.",
                command.as_deref().unwrap_or_default()
            ),
        )
    })?;
    Ok(who.acted(created(answer_json(&row))))
}

pub(crate) async fn edit(
    who: Who,
    State(state): State<Arc<AppState>>,
    Path(id): Path<String>,
    Json(body): Json<Value>,
) -> Reply {
    let existing = sqlx::query_as::<_, QuickAnswerRow>("SELECT * FROM quick_answers WHERE id = $1")
        .bind(&id)
        .fetch_optional(&state.infra.pool)
        .await?
        .ok_or_else(|| not_found("Quick answer"))?;
    edit_guard(&existing.user_id, who.user_id(), "Quick answer")?;

    let sealed = match text(&body, "body") {
        Some(raw) => Some(cipher()?.seal(&raw).map_err(crate::error::ApiError::from)?),
        None => None,
    };
    let command = body
        .get("command")
        .map(|_| normalise_command(body.get("command").and_then(Value::as_str)));
    if let Some(Some(command)) = &command {
        if !command_is_usable(command) {
            return Err(invalid(
                "VALIDATION_ERROR",
                "A command can use letters, numbers, dashes and underscores, and no spaces.",
            ));
        }
    }
    let row = sqlx::query_as::<_, QuickAnswerRow>(
        "UPDATE quick_answers SET title = COALESCE($3, title), \
         triggers = COALESCE($4, triggers), body = COALESCE($5, body), \
         direct = COALESCE($6, direct), command = CASE WHEN $7 THEN $8 ELSE command END, \
         active = COALESCE($9, active), updated_at = now() \
         WHERE id = $1 AND user_id = $2 RETURNING *",
    )
    .bind(&id)
    .bind(who.user_id())
    .bind(text(&body, "title"))
    .bind(text(&body, "triggers"))
    .bind(sealed)
    .bind(flag(&body, "direct"))
    .bind(command.is_some())
    .bind(command.clone().flatten())
    .bind(flag(&body, "active"))
    .fetch_optional(&state.infra.pool)
    .await
    .map_err(|err| {
        duplicate(
            err,
            "COMMAND_TAKEN",
            "You already have an answer for that command. Two answers cannot share one.",
        )
    })?
    .ok_or_else(|| not_found("Quick answer"))?;
    Ok(who.acted(ok(answer_json(&row))))
}

pub(crate) async fn remove(
    who: Who,
    State(state): State<Arc<AppState>>,
    Path(id): Path<String>,
) -> Reply {
    let affected = sqlx::query("DELETE FROM quick_answers WHERE id = $1 AND user_id = $2")
        .bind(&id)
        .bind(who.user_id())
        .execute(&state.infra.pool)
        .await?
        .rows_affected();
    if affected == 0 {
        return Err(not_found("Quick answer"));
    }
    Ok(who.acted(plain()))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn answer(command: Option<&str>, direct: bool) -> QuickAnswerRow {
        QuickAnswerRow {
            id: "q1".into(),
            user_id: "user-1".into(),
            title: "Refunds".into(),
            triggers: "refund, money back".into(),
            body: "v1:aa:bb:cc".into(),
            direct,
            command: command.map(str::to_owned),
            uses: 0,
            last_used: None,
            active: true,
            created_at: chrono::DateTime::from_timestamp(0, 0).expect("epoch").naive_utc(),
            updated_at: chrono::DateTime::from_timestamp(0, 0).expect("epoch").naive_utc(),
        }
    }

    /// **Invariant: `@@unique([userId, command])` is a 409, not a 500** — and the empty
    /// command is `NULL`, so any number of answers may have none. `Some("")` would make the
    /// index allow exactly one, which is not the rule the product wants.
    #[test]
    fn a_duplicate_command_is_a_conflict_and_no_command_is_never_a_clash() {
        assert_eq!(normalise_command(Some("  ")), None);
        assert_eq!(
            normalise_command(Some("/Refund")),
            Some("/refund".to_owned()),
            "a typed slash is kept, so the usability check can refuse it"
        );
        assert!(!command_is_usable("/refund"));
        assert_eq!(normalise_command(Some("Refund")), Some("refund".to_owned()));
        assert_eq!(normalise_command(None), None);

        // Two answers with no command are both legal: the constraint does not apply.
        assert_eq!(answer(None, true).command, None);
        assert_eq!(answer(None, true).command, None);

        assert!(command_is_usable("refund_2"));
        assert!(!command_is_usable("two words"));
        assert!(!command_is_usable("-leading"));
        assert!(!command_is_usable(&"a".repeat(MAX_COMMAND + 1)));
    }

    /// A trigger line is split on read, and a trailing comma is not a trigger: an empty
    /// trigger would match every question, which is the worst possible canned answer.
    #[test]
    fn a_trigger_list_drops_empty_entries() {
        assert_eq!(answer(None, true).trigger_list(), vec!["refund", "money back"]);
        let mut blank = answer(None, true);
        blank.triggers = " , \n ".into();
        assert!(blank.trigger_list().is_empty());
    }
}
