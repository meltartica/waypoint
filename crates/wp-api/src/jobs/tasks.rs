//! The scheduled-task sweeper: the row **is** the schedule.
//!
//! ## One claim instead of one lease
//!
//! The TypeScript held a Redis lease around the whole sweep. Here each task claims
//! **itself**, with `UPDATE … SET next_run_at = $next WHERE id = $1 AND next_run_at <=
//! $now RETURNING id`: the winner advances the row and runs the task, the loser's
//! statement matches nothing and it moves on. That is stronger than a sweep-wide lease
//! (two replicas still make progress, on different tasks) and it needs no lock to expire,
//! which is the failure a lease has.
//!
//! ## A failure still advances the schedule
//!
//! [`run_task`] records a missing prompt or model as a **failure that advances**
//! `next_run_at`. Without that, a task whose model was deleted retries every minute
//! forever, and the operator's log fills with the same line instead of one that says what
//! is wrong once per occurrence.
//!
//! ## The prompt is ciphertext
//!
//! `scheduled_tasks.prompt` is AES-256-GCM in a `v1:` envelope when a
//! `PERSONALIZATION_KEY` (or `ENCRYPTION_KEY`) is configured, and plaintext otherwise.
//! Both spellings are in real databases, so the decision is per row, and a row whose
//! envelope will not open becomes `None` — which `run_task` records as "the stored prompt
//! could not be read" rather than sending the envelope to a model.

use chrono::NaiveDateTime;
use wp_features::sched::{run_task, select_due, ScheduledTask, TaskUpdate, MAX_PER_SWEEP};
use wp_core::{PersonalCrypto, ENVELOPE_PREFIX};

use crate::state::AppState;

const DUE_SQL: &str = "SELECT * FROM scheduled_tasks WHERE enabled AND next_run_at IS NOT NULL \
     AND next_run_at <= $1 ORDER BY next_run_at ASC LIMIT $2";
const CLAIM_SQL: &str = "UPDATE scheduled_tasks SET next_run_at = $2, last_run_at = $3, \
     updated_at = NOW() WHERE id = $1 AND next_run_at IS NOT NULL AND next_run_at <= $3 \
     RETURNING id";
const RECORD_SQL: &str = "UPDATE scheduled_tasks SET last_status = $2, last_error = $3, \
     last_output = $4, last_run_at = $5, next_run_at = $6, run_count = run_count + $7, \
     failure_count = failure_count + $8, updated_at = NOW() WHERE id = $1";
const TENANT_SQL: &str = "SELECT tenant_id FROM users WHERE id = $1";

/// How far a claimed task's `next_run_at` is pushed when its cron expression does not
/// parse.
///
/// A produced value is required: claiming with `NULL` would let the next sweep select the
/// row again immediately. An hour is the shortest gap that cannot become a hot loop, and
/// [`run_task`] overwrites it with the real answer within the same sweep.
const UNPARSED_PUSH: chrono::Duration = chrono::Duration::hours(1);

/// What one sweep did.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct Sweep {
    /// Tasks the sweep selected, after the per-sweep cap.
    pub due: usize,
    /// Tasks this process claimed and ran.
    pub ran: usize,
    /// Of those, how many were recorded as a failure.
    pub failed: usize,
    /// Tasks another process claimed first.
    pub skipped: usize,
}

/// One sweep.
pub async fn tick(state: &AppState) -> Sweep {
    let now = super::now(state);
    let rows = match sqlx::query_as::<_, wp_db::models::scheduled_task::ScheduledTaskRow>(DUE_SQL)
        .bind(now)
        .bind(MAX_PER_SWEEP as i64)
        .fetch_all(&state.infra.pool)
        .await
    {
        Ok(rows) => rows,
        Err(err) => {
            tracing::warn!(error = %err, "the due scheduled tasks could not be read");
            return Sweep::default();
        }
    };
    if rows.is_empty() {
        return Sweep::default();
    }
    let crypto = PersonalCrypto::shared()
        .ok()
        .filter(|cipher| cipher.is_available());
    let tasks: Vec<ScheduledTask> = rows.iter().map(|row| task_of(row, crypto)).collect();
    let batch = select_due(&tasks, now);
    let mut sweep = Sweep {
        due: batch.batch.len(),
        ..Sweep::default()
    };
    for task in batch.batch {
        if !claim(state, task, now).await {
            sweep.skipped += 1;
            continue;
        }
        let executor = state.features.chat.scoped(tenant_of(state, &task.user_id).await);
        let update = run_task(&executor, task, now).await;
        record(state, &task.id, &update).await;
        sweep.ran += 1;
        if !update.is_success() {
            sweep.failed += 1;
        }
    }
    sweep
}

/// One row as the scheduler's value.
fn task_of(
    row: &wp_db::models::scheduled_task::ScheduledTaskRow,
    crypto: Option<&PersonalCrypto>,
) -> ScheduledTask {
    ScheduledTask {
        id: row.id.clone(),
        user_id: row.user_id.clone(),
        name: row.name.clone(),
        prompt: prompt_of(&row.prompt, crypto),
        schedule: row.schedule.clone(),
        provider: row.provider.clone(),
        model: row.model.clone(),
        enabled: row.enabled,
        next_run_at: row.next_run_at,
    }
}

/// The prompt, decrypting only what is an envelope.
///
/// A plaintext prompt must pass through untouched: `open_safe` on plaintext fails, so
/// decrypting unconditionally would turn every pre-encryption task into "unreadable".
fn prompt_of(stored: &str, crypto: Option<&PersonalCrypto>) -> Option<String> {
    if stored.trim().is_empty() {
        return None;
    }
    if stored.split(':').next() != Some(ENVELOPE_PREFIX) {
        return Some(stored.to_owned());
    }
    crypto?.open_safe(stored)
}

/// Claim the row for this process. `true` when this caller won it.
async fn claim(state: &AppState, task: &ScheduledTask, now: NaiveDateTime) -> bool {
    let next = wp_features::cron::next_cron_time(&task.schedule, now).unwrap_or(now + UNPARSED_PUSH);
    match sqlx::query(CLAIM_SQL)
        .bind(&task.id)
        .bind(next)
        .bind(now)
        .execute(&state.infra.pool)
        .await
    {
        Ok(done) => done.rows_affected() > 0,
        Err(err) => {
            tracing::warn!(error = %err, task = %task.id, "a scheduled task could not be claimed");
            false
        }
    }
}

/// Write what the run produced back to the row.
async fn record(state: &AppState, id: &str, update: &TaskUpdate) {
    let done = sqlx::query(RECORD_SQL)
        .bind(id)
        .bind(update.status)
        .bind(&update.error)
        .bind(&update.output)
        .bind(update.last_run_at)
        .bind(update.next_run_at)
        .bind(update.run_count_delta)
        .bind(update.failure_count_delta)
        .execute(&state.infra.pool)
        .await;
    if let Err(err) = done {
        tracing::warn!(error = %err, task = id, "a scheduled task's result could not be stored");
    }
}

/// The owner's tenant, so a tenant-scoped task routes through that tenant's accounts.
///
/// A read failure answers `None`, which is the shared pool: running on a shared account is
/// recoverable, while refusing to run would make a database blip into a missed schedule.
async fn tenant_of(state: &AppState, user_id: &str) -> Option<String> {
    sqlx::query_scalar::<_, Option<String>>(TENANT_SQL)
        .bind(user_id)
        .fetch_optional(&state.infra.pool)
        .await
        .ok()
        .flatten()
        .flatten()
}

#[cfg(test)]
mod tests;
