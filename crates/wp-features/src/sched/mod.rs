//! The loop that makes a scheduled task actually happen.
//!
//! Ported from `services/task-scheduler.ts`. A task is a stored prompt plus a cron
//! schedule, so running one is "ask the gateway, as its owner, and keep the answer".
//! Nothing about that needs a queue: the query that finds due work is one indexed read, and
//! the answer is written back onto the same row. `next_run_at` is the only state, which is
//! what makes the sweep safe to repeat — a run that crashes before it records an outcome
//! simply comes due again.
//!
//! ## Two facts this module exists to encode
//!
//! - **It runs as the task's owner.** Everything the provider call does — routing, quota,
//!   the request row, the cost — goes through the normal caller path with that person's
//!   id, so a scheduled task shows up in their usage exactly like a request they made
//!   themselves, because that is what it is.
//! - **A missing model is a recorded failure, not a silent skip.** The prompt is the point
//!   of the task and the model is the only thing that can run it; recording the failure
//!   **and advancing `next_run_at`** says so once, instead of retrying every minute
//!   forever. That is [`run::run_task`]'s contract and the reason it returns an update
//!   rather than a value.
//!
//! ## Bounds, and why each one exists
//!
//! | Constant | Value | Why |
//! |---|---:|---|
//! | [`SWEEP_INTERVAL_SECS`] | 60 | a minute is the resolution of a cron field |
//! | [`FIRST_SWEEP_DELAY_SECS`] | 15 | a boot-time stampede competes with role seeding and the price snapshot, and a task that came due while the process was down is still due a minute later |
//! | [`MAX_PER_SWEEP`] | 20 | so a backlog cannot stampede the provider in one minute |
//! | [`RUN_TIMEOUT_SECS`] | 300 | a hung run would hold its slot until the process restarted |
//! | [`LEASE_TTL_SECS`] | 900 | 20 runs of 5 minutes, and it is renewed while held |
//!
//! The in-process `sweeping` flag and the Redis lease are **both** required: one stops a slow
//! sweep stacking on the next tick in this process, the other stops two containers paying
//! for the same task.

use chrono::NaiveDateTime;
use wp_db::models::ScheduledTaskRow;

pub mod run;
pub mod sweep;

pub use run::run_task;
pub use sweep::{select_due, DueBatch};

/// How often due work is looked for.
pub const SWEEP_INTERVAL_SECS: u64 = 60;

/// The first sweep is delayed, never immediate.
pub const FIRST_SWEEP_DELAY_SECS: u64 = 15;

/// Per sweep, so a backlog cannot stampede the provider in one minute.
pub const MAX_PER_SWEEP: usize = 20;

/// Ceiling on one run.
pub const RUN_TIMEOUT_SECS: u64 = 300;

/// How long the sweep lease is held.
pub const LEASE_TTL_SECS: u64 = 900;

/// The lease name, so one `SCAN` can find this job's key.
pub const LEASE_NAME: &str = "scheduled-tasks";

/// The `last_status` value for a run that succeeded.
pub const STATUS_SUCCESS: &str = "success";

/// The `last_status` value for a run that failed.
pub const STATUS_FAILED: &str = "failed";

/// One task, as the scheduler sees it: the row's schedule plus the **decrypted** prompt.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ScheduledTask {
    /// Row id.
    pub id: String,
    /// Owner. The run happens with this person's authority.
    pub user_id: String,
    /// Display name.
    pub name: String,
    /// The decrypted prompt, or `None` when the stored ciphertext could not be read.
    pub prompt: Option<String>,
    /// Five-field cron, in the instance timezone.
    pub schedule: String,
    /// Provider to run with, or `None` to let routing decide.
    pub provider: Option<String>,
    /// Model to run with, or `None` (which is a recorded failure, not a default).
    pub model: Option<String>,
    /// Whether the sweep should pick this row up.
    pub enabled: bool,
    /// When the sweep will next consider it.
    pub next_run_at: Option<NaiveDateTime>,
}

impl ScheduledTask {
    /// Project a row, taking the decrypted prompt beside it.
    ///
    /// Decryption is the caller's job for the same reason it is everywhere else in this
    /// crate: the key lives in the process, and a module that reads ciphertext must be able
    /// to fail without guessing. `None` means the ciphertext could not be opened, which
    /// [`run_task`] records as a failure.
    pub fn from_row(row: &ScheduledTaskRow, prompt: Option<String>) -> Self {
        Self {
            id: row.id.clone(),
            user_id: row.user_id.clone(),
            name: row.name.clone(),
            prompt,
            schedule: row.schedule.clone(),
            provider: row.provider.clone().filter(|value| !value.is_empty()),
            model: row.model.clone().filter(|value| !value.is_empty()),
            enabled: row.enabled,
            next_run_at: row.next_run_at,
        }
    }

    /// Whether the sweep should run this row now.
    ///
    /// `next_run_at` must be present: a row whose schedule never produced a time is not
    /// due, and treating `None` as "due immediately" would run it every tick.
    pub fn is_due(&self, now: NaiveDateTime) -> bool {
        self.enabled && self.next_run_at.is_some_and(|at| at <= now)
    }
}

/// What one attempt recorded on the row.
///
/// The scheduler returns this rather than writing, so the write path is one statement in
/// `wp-api` and the decision is testable without a database.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TaskUpdate {
    /// `last_status`.
    pub status: &'static str,
    /// `last_output`, truncated, on success.
    pub output: Option<String>,
    /// `last_error` on failure.
    pub error: Option<String>,
    /// `last_run_at`: **every** attempt sets it, including a failed one.
    pub last_run_at: NaiveDateTime,
    /// `next_run_at`: **every** attempt advances it, including a failed one.
    pub next_run_at: Option<NaiveDateTime>,
    /// Added to `run_count`.
    pub run_count_delta: i32,
    /// Added to `failure_count`.
    pub failure_count_delta: i32,
}

impl TaskUpdate {
    /// A recorded failure that still moves the schedule forward.
    pub fn failed(error: impl Into<String>, now: NaiveDateTime, next: Option<NaiveDateTime>) -> Self {
        Self {
            status: STATUS_FAILED,
            output: None,
            error: Some(error.into()),
            last_run_at: now,
            next_run_at: next,
            run_count_delta: 0,
            failure_count_delta: 1,
        }
    }

    /// A successful run.
    pub fn succeeded(output: impl Into<String>, now: NaiveDateTime, next: Option<NaiveDateTime>) -> Self {
        Self {
            status: STATUS_SUCCESS,
            output: Some(output.into()),
            error: None,
            last_run_at: now,
            next_run_at: next,
            run_count_delta: 1,
            failure_count_delta: 0,
        }
    }

    /// True when this attempt produced an answer.
    pub fn is_success(&self) -> bool {
        self.status == STATUS_SUCCESS
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn task(enabled: bool, next_run_at: Option<NaiveDateTime>) -> ScheduledTask {
        ScheduledTask {
            id: "t1".into(),
            user_id: "u1".into(),
            name: "Morning brief".into(),
            prompt: Some("summarise my inbox".into()),
            schedule: "0 9 * * *".into(),
            provider: None,
            model: Some("gpt-4o".into()),
            enabled,
            next_run_at,
        }
    }

    /// A row without a next run time is not due, and a disabled row never is.
    #[test]
    fn a_task_without_a_next_run_time_is_not_due() {
        let now = chrono::DateTime::UNIX_EPOCH.naive_utc();
        assert!(!task(true, None).is_due(now));
        assert!(!task(false, Some(now)).is_due(now));
        assert!(task(true, Some(now)).is_due(now));
        assert!(!task(true, Some(now + chrono::Duration::seconds(60))).is_due(now));
    }

    /// An empty `provider`/`model` string means "unset", not "a column with a blank value":
    /// a blank model must reach the recorded-failure path rather than a provider call.
    #[test]
    fn a_blank_column_reads_as_unset() {
        let row = ScheduledTaskRow {
            id: "t1".into(),
            user_id: "u1".into(),
            name: "x".into(),
            prompt: "v1:a:b:c".into(),
            schedule: "0 9 * * *".into(),
            provider: Some(String::new()),
            model: Some(String::new()),
            enabled: true,
            last_run_at: None,
            next_run_at: None,
            last_status: None,
            last_error: None,
            last_output: None,
            run_count: 0,
            failure_count: 0,
            created_at: chrono::DateTime::UNIX_EPOCH.naive_utc(),
            updated_at: chrono::DateTime::UNIX_EPOCH.naive_utc(),
        };
        let task = ScheduledTask::from_row(&row, None);
        assert_eq!(task.provider, None);
        assert_eq!(task.model, None);
        assert_eq!(task.prompt, None, "an unreadable prompt is not silently empty");
    }
}
