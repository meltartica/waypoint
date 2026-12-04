//! `scheduled_tasks`: a recurring job, where **the row is the schedule**.
//!
//! Stored as a cron expression plus a prompt rather than as a queue row, because the
//! scheduler is a thin trigger and the work is always "run this prompt".
//! `lastRunAt`/`nextRunAt` exist so the UI can answer "did it run" without scanning
//! logs. The sweep is `enabled AND next_run_at <= now`, which is why
//! `@@index([enabled, nextRunAt])` exists: without it every tick scans the table.
//!
//! Two rules the columns encode:
//!
//! - **A missing model is a recorded failure that still advances `next_run_at`.** A
//!   silent skip retries every minute forever; a recorded failure is visible and
//!   moves on.
//! - **A null `model` means "let routing decide"**, which is a real answer and not a
//!   misconfiguration.

use chrono::NaiveDateTime;
use sqlx::FromRow;

/// One row of `scheduled_tasks`.
#[derive(Debug, Clone, FromRow)]
pub struct ScheduledTaskRow {
    /// Row id.
    pub id: String,
    /// Owner.
    pub user_id: String,
    /// Display name.
    pub name: String,
    /// What to ask the model, as ciphertext: a task prompt is as personal as a chat
    /// message.
    pub prompt: String,
    /// Standard five-field cron, in the instance timezone.
    pub schedule: String,
    /// Provider to run with, or `None` to let routing decide.
    pub provider: Option<String>,
    /// Model to run with, or `None` to let routing decide.
    pub model: Option<String>,
    /// Whether the sweep should pick this row up.
    pub enabled: bool,
    /// Last attempt.
    pub last_run_at: Option<NaiveDateTime>,
    /// When the sweep will next consider it. **Advanced by every attempt**, including
    /// a failed one.
    pub next_run_at: Option<NaiveDateTime>,
    /// Outcome of the last attempt.
    pub last_status: Option<String>,
    /// Error text of the last attempt.
    pub last_error: Option<String>,
    /// Truncated output of the last run, for the list.
    pub last_output: Option<String>,
    /// Successful runs.
    pub run_count: i32,
    /// Consecutive failures.
    pub failure_count: i32,
    /// Creation time, UTC.
    pub created_at: NaiveDateTime,
    /// Last write, UTC.
    pub updated_at: NaiveDateTime,
}

impl ScheduledTaskRow {
    /// Whether the sweep should run this row now.
    ///
    /// `next_run_at` must be present: a row whose schedule never produced a time is
    /// not due, and treating `None` as "due immediately" would run it every tick.
    #[must_use]
    pub fn is_due(&self, now: NaiveDateTime) -> bool {
        self.enabled && self.next_run_at.is_some_and(|at| at <= now)
    }

    /// The provider pin, when there is one.
    ///
    /// A provider-named task routes **only** through that provider with no fallback:
    /// "run this on Anthropic" must fail loudly rather than quietly running
    /// somewhere else.
    pub fn provider_pin(&self) -> crate::error::Result<Option<wp_types::ProviderName>> {
        match self.provider.as_deref() {
            None | Some("") => Ok(None),
            Some(p) => Ok(Some(p.parse()?)),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn task(enabled: bool, next_run_at: Option<NaiveDateTime>) -> ScheduledTaskRow {
        ScheduledTaskRow {
            id: "t1".into(),
            user_id: "u1".into(),
            name: "Morning brief".into(),
            prompt: "v1:aa:bb:cc".into(),
            schedule: "0 9 * * *".into(),
            provider: None,
            model: None,
            enabled,
            last_run_at: None,
            next_run_at,
            last_status: None,
            last_error: None,
            last_output: None,
            run_count: 0,
            failure_count: 0,
            created_at: crate::test_support::epoch(),
            updated_at: crate::test_support::epoch(),
        }
    }

    /// A row with no `next_run_at` is not due: reading `None` as "now" runs it every
    /// tick, which is the opposite of a schedule.
    #[test]
    fn a_task_without_a_next_run_time_is_not_due() {
        let now = crate::test_support::epoch();
        assert!(!task(true, None).is_due(now));
        assert!(!task(false, Some(now)).is_due(now));
        assert!(task(true, Some(now)).is_due(now));
        assert!(!task(true, Some(now + chrono::Duration::seconds(60))).is_due(now));
    }

    /// No provider means routing decides; a pinned provider must parse, and an
    /// unknown one is an error rather than a silently unpinned task.
    #[test]
    fn a_provider_pin_is_optional_and_must_be_meaningful() {
        assert_eq!(task(true, None).provider_pin().unwrap(), None);
        let mut pinned = task(true, None);
        pinned.provider = Some("anthropic".into());
        assert_eq!(pinned.provider_pin().unwrap(), Some(wp_types::ProviderName::Anthropic));
        pinned.provider = Some("nope".into());
        assert!(pinned.provider_pin().is_err());
    }
}
