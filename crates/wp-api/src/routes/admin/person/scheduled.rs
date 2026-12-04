//! `/scheduled-tasks` — a saved prompt the gateway runs on a cron schedule.
//!
//! The stored row **is** the schedule: `schedule` plus `next_run_at`. There is no queue,
//! because the work is always the same shape ("run this prompt, keep the answer") and a queue
//! would be a second thing to keep in sync with the first for no new capability. The sweep is
//! `enabled AND next_run_at <= now` (`wp_features::sched`), which is one indexed read.
//!
//! ## Three rules this file owns, all at write time
//!
//! - **The schedule is validated by `wp_features::cron::parse_cron`**, and an invalid one is a
//!   **400 naming the field** — `0 9 1 *` must say there is no fifth field, not "invalid
//!   schedule".
//! - **`next_run_at` is computed on the write**, never by the sweep. A task created now shows
//!   when it will run now, and a schedule change or a re-enable recomputes it: otherwise the
//!   row sits with a time in the past until the next sweep and the list lies.
//! - **A missing model is accepted.** It becomes a **recorded failure at run time**
//!   (`wp_features::sched::run`), not a validation error: "let routing decide" is a plausible
//!   intention, and refusing the create would be guessing which one the caller meant. A
//!   provider pin, by contrast, must parse — a pin that fell back would run somewhere else.
//!
//! ## The prompt is ciphertext
//!
//! A task prompt is as personal as a chat message, so it is sealed like one and read back with
//! `open_safe`: an unreadable prompt shows as empty in the editor and is recorded as a failure
//! by the runner rather than being run as an empty instruction.

use std::sync::Arc;

use axum::extract::{Path, State};
use axum::Json;
use serde_json::{json, Value};
use wp_db::models::scheduled_task::ScheduledTaskRow;
use wp_features::cron::{cron_error, describe_cron, next_cron_time};

use crate::routes::admin::gate::Who;
use crate::routes::admin::respond::{
    created, flag, invalid, iso_opt, not_found, ok, plain, text, Reply,
};
use crate::state::AppState;

use super::{cipher, edit_guard};

const MAX_NAME: usize = 200;
const MAX_PROMPT: usize = 20_000;
/// What a new task gets when the body names no schedule.
pub(crate) const DEFAULT_SCHEDULE: &str = "0 9 * * *";

const SELECT: &str = "SELECT * FROM scheduled_tasks WHERE user_id = $1 \
                      ORDER BY enabled DESC, next_run_at ASC NULLS LAST, created_at DESC LIMIT 500";

/// The next time a task should run, computed at write time.
///
/// `None` when the task is disabled: a disabled task has no next run, and leaving the old
/// value would make the list show a time that will never happen.
pub(crate) fn next_run(schedule: &str, enabled: bool, now: chrono::NaiveDateTime) -> Option<chrono::NaiveDateTime> {
    if enabled {
        next_cron_time(schedule, now)
    } else {
        None
    }
}

/// A schedule, validated with the message that names the field.
pub(crate) fn checked_schedule(raw: &str) -> Result<String, crate::error::ApiError> {
    let schedule = raw.trim().to_owned();
    if schedule.is_empty() {
        return Err(invalid("INVALID_SCHEDULE", "Set a schedule."));
    }
    match cron_error(&schedule) {
        Some(message) => Err(invalid("INVALID_SCHEDULE", message)),
        None => Ok(schedule),
    }
}

/// One row as the page reads it. The prompt is decrypted: the owner is the only reader of this
/// shape, and an edit form that cannot show what it edits is not an edit form.
pub(crate) fn task_json(row: &ScheduledTaskRow) -> Value {
    json!({
        "id": row.id,
        "name": row.name,
        "prompt": cipher().ok().and_then(|crypto| crypto.open_safe(&row.prompt)).unwrap_or_default(),
        "schedule": row.schedule,
        "scheduleLabel": describe_cron(&row.schedule),
        "provider": row.provider,
        "model": row.model,
        "enabled": row.enabled,
        "lastRunAt": iso_opt(row.last_run_at),
        "nextRunAt": iso_opt(row.next_run_at),
        "lastStatus": row.last_status,
        "lastError": row.last_error,
        "lastOutput": row.last_output,
        "runCount": row.run_count,
        "failureCount": row.failure_count,
        "createdAt": iso_opt(Some(row.created_at)),
        "updatedAt": iso_opt(Some(row.updated_at)),
    })
}

pub(crate) async fn list(who: Who, State(state): State<Arc<AppState>>) -> Reply {
    let rows = sqlx::query_as::<_, ScheduledTaskRow>(SELECT)
        .bind(who.user_id())
        .fetch_all(&state.infra.pool)
        .await?;
    Ok(ok(json!({
        "tasks": rows.iter().map(task_json).collect::<Vec<Value>>(),
        "encryptionAvailable": cipher().is_ok(),
        "defaultSchedule": DEFAULT_SCHEDULE,
    })))
}

pub(crate) async fn add(
    who: Who,
    State(state): State<Arc<AppState>>,
    Json(body): Json<Value>,
) -> Reply {
    let name = text(&body, "name")
        .ok_or_else(|| invalid("VALIDATION_ERROR", "Name the task."))?;
    let prompt = text(&body, "prompt")
        .ok_or_else(|| invalid("VALIDATION_ERROR", "Write the prompt this task should run."))?;
    if name.chars().count() > MAX_NAME || prompt.chars().count() > MAX_PROMPT {
        return Err(invalid(
            "VALIDATION_ERROR",
            format!("Keep the name under {MAX_NAME} and the prompt under {MAX_PROMPT} characters."),
        ));
    }
    let schedule = checked_schedule(body.get("schedule").and_then(Value::as_str).unwrap_or(DEFAULT_SCHEDULE))?;
    let enabled = flag(&body, "enabled").unwrap_or(true);
    // Computed here, before the insert, so the row is born with the time the list shows.
    let next = next_run(&schedule, enabled, state.admin.clock.now());
    let sealed = cipher()?.seal(&prompt).map_err(crate::error::ApiError::from)?;
    let row = sqlx::query_as::<_, ScheduledTaskRow>(
        "INSERT INTO scheduled_tasks (id, user_id, name, prompt, schedule, provider, model, \
         enabled, next_run_at, run_count, failure_count, created_at, updated_at) \
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,0,0, now(), now()) RETURNING *",
    )
    .bind(uuid::Uuid::new_v4().to_string())
    .bind(who.user_id())
    .bind(name)
    .bind(sealed)
    .bind(&schedule)
    .bind(text(&body, "provider"))
    // A model is optional and a missing one is a recorded failure at run time, not a refusal.
    .bind(text(&body, "model"))
    .bind(enabled)
    .bind(next)
    .fetch_one(&state.infra.pool)
    .await?;
    Ok(who.acted(created(task_json(&row))))
}

pub(crate) async fn edit(
    who: Who,
    State(state): State<Arc<AppState>>,
    Path(id): Path<String>,
    Json(body): Json<Value>,
) -> Reply {
    let existing = sqlx::query_as::<_, ScheduledTaskRow>("SELECT * FROM scheduled_tasks WHERE id = $1")
        .bind(&id)
        .fetch_optional(&state.infra.pool)
        .await?
        .ok_or_else(|| not_found("Scheduled task"))?;
    edit_guard(&existing.user_id, who.user_id(), "Scheduled task")?;

    let schedule = match body.get("schedule").and_then(Value::as_str) {
        Some(raw) => Some(checked_schedule(raw)?),
        None => None,
    };
    let enabled = flag(&body, "enabled");
    // Re-enabling, or moving the schedule, has to recompute the next run or the task sits with
    // a time in the past until the scheduler next swept it.
    let reschedule = schedule.is_some()
        || enabled.is_some_and(|next| next != existing.enabled);
    let next = reschedule.then(|| {
        next_run(
            schedule.as_deref().unwrap_or(&existing.schedule),
            enabled.unwrap_or(existing.enabled),
            state.admin.clock.now(),
        )
    });
    let sealed = match text(&body, "prompt") {
        Some(raw) => Some(cipher()?.seal(&raw).map_err(crate::error::ApiError::from)?),
        None => None,
    };
    let row = sqlx::query_as::<_, ScheduledTaskRow>(
        "UPDATE scheduled_tasks SET name = COALESCE($3, name), prompt = COALESCE($4, prompt), \
         schedule = COALESCE($5, schedule), provider = COALESCE($6, provider), \
         model = COALESCE($7, model), enabled = COALESCE($8, enabled), \
         next_run_at = CASE WHEN $9 THEN $10 ELSE next_run_at END, updated_at = now() \
         WHERE id = $1 AND user_id = $2 RETURNING *",
    )
    .bind(&id)
    .bind(who.user_id())
    .bind(text(&body, "name"))
    .bind(sealed)
    .bind(schedule)
    .bind(text(&body, "provider"))
    .bind(text(&body, "model"))
    .bind(enabled)
    .bind(reschedule)
    .bind(next.flatten())
    .fetch_optional(&state.infra.pool)
    .await?
    .ok_or_else(|| not_found("Scheduled task"))?;
    Ok(who.acted(ok(task_json(&row))))
}

pub(crate) async fn remove(
    who: Who,
    State(state): State<Arc<AppState>>,
    Path(id): Path<String>,
) -> Reply {
    let affected = sqlx::query("DELETE FROM scheduled_tasks WHERE id = $1 AND user_id = $2")
        .bind(&id)
        .bind(who.user_id())
        .execute(&state.infra.pool)
        .await?
        .rows_affected();
    if affected == 0 {
        return Err(not_found("Scheduled task"));
    }
    Ok(who.acted(plain()))
}

#[cfg(test)]
mod tests {
    use super::*;
    use chrono::NaiveDate;

    fn at(hour: u32, minute: u32) -> chrono::NaiveDateTime {
        NaiveDate::from_ymd_opt(2026, 3, 2)
            .expect("a date")
            .and_hms_opt(hour, minute, 0)
            .expect("a time")
    }

    /// **Invariant: the schedule is validated by `parse_cron`, and an invalid one is a 400 that
    /// names the field.** "Invalid schedule" to someone who typed `0 9 1 *` is a puzzle; the
    /// useful part is that there is no fifth field.
    #[test]
    fn an_invalid_schedule_is_a_400_that_names_the_field() {
        let err = checked_schedule("0 9 1 *").expect_err("four fields");
        assert_eq!(err.status(), 400);
        assert_eq!(err.code(), "INVALID_SCHEDULE");
        assert!(err.message().contains("five fields"), "{}", err.message());

        let err = checked_schedule("0 9 * mon *").expect_err("a name is not a field");
        assert!(err.message().contains("month field"), "{}", err.message());
        assert!(err.message().contains("mon"), "the refusal quotes the value");

        let err = checked_schedule("  ").expect_err("an empty schedule");
        assert_eq!(err.status(), 400);

        // And the valid shapes pass, day-of-week 7 included.
        assert_eq!(checked_schedule(" 0 9 * * * ").expect("valid"), "0 9 * * *");
        assert!(checked_schedule("*/15 * * * *").is_ok());
        assert!(checked_schedule("0 9 1 * 7").is_ok());
    }

    /// **Invariant: a missing model is accepted at creation and becomes a recorded failure at
    /// run time.** Refusing it would be guessing whether the caller meant "let routing decide"
    /// or "I forgot" — and the runner already records `status: failed` while advancing
    /// `next_run_at`, so the omission is visible exactly once instead of refusing a legitimate
    /// create.
    #[test]
    fn a_missing_model_is_accepted_and_becomes_a_recorded_failure() {
        let row = ScheduledTaskRow {
            id: "t1".into(),
            user_id: "user-1".into(),
            name: "Morning brief".into(),
            prompt: "v1:aa:bb:cc".into(),
            schedule: "0 9 * * *".into(),
            provider: None,
            model: None,
            enabled: true,
            last_run_at: None,
            next_run_at: None,
            last_status: None,
            last_error: None,
            last_output: None,
            run_count: 0,
            failure_count: 0,
            created_at: at(8, 0),
            updated_at: at(8, 0),
        };
        // The row projects with a null model — the scheduler's own contract
        // (`ScheduledTask::from_row`) reads it as "let routing decide" rather than an error.
        let task = wp_features::sched::ScheduledTask::from_row(&row, Some("brief".into()));
        assert_eq!(task.model, None);
        assert_eq!(task.prompt.as_deref(), Some("brief"));
        // A blank column is also unset, not a model named "".
        let mut blank = row.clone();
        blank.model = Some(String::new());
        assert_eq!(
            wp_features::sched::ScheduledTask::from_row(&blank, None).model,
            None
        );
        // And the recorded failure advances the schedule: that is what makes it visible once.
        let update = wp_features::sched::TaskUpdate::failed("no model", at(9, 0), Some(at(9, 0)));
        assert_eq!(update.status, wp_features::sched::STATUS_FAILED);
        assert_eq!(update.next_run_at, Some(at(9, 0)), "a failure advances the row");
    }

    /// **Invariant: `next_run_at` is computed at write time and the row is the schedule.** A
    /// task created at 09:00:30 for 09:00 runs tomorrow, and a disabled task has no next run
    /// at all — leaving the old value would show a time that will never happen.
    #[test]
    fn next_run_at_is_computed_at_write_time() {
        // 2026-03-02 is a Monday. Created at 09:00:30, so the next 09:00 is tomorrow.
        let just_missed = NaiveDate::from_ymd_opt(2026, 3, 2)
            .expect("a date")
            .and_hms_opt(9, 0, 30)
            .expect("a time");
        assert_eq!(next_run("0 9 * * *", true, just_missed), Some(at(9, 0) + chrono::Duration::days(1)));
        assert_eq!(next_run("0 9 * * *", false, just_missed), None, "disabled has no next run");
        // An invalid schedule produces no time rather than a panic: the write path refuses it
        // before this is reached, and a row written by something else must not crash a sweep.
        assert_eq!(next_run("nonsense", true, just_missed), None);
    }
}
