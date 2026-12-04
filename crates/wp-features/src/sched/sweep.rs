//! Choosing what is due, and staying inside one minute's budget.
//!
//! Ported from `runDueTasks`' selection half. One indexed read (`enabled AND next_run_at <=
//! now`) and a hard cap per sweep, because these are real provider calls that cost real
//! money: firing twenty at once would spend a minute's whole budget in one burst while
//! competing with the person's own interactive requests for the same accounts.
//!
//! The rest stay due and are picked up by the next sweep, which is reported rather than
//! silently dropped: a deferral count is the difference between "the backlog is being worked
//! through" and "tasks have stopped".
//!
//! **Sequential on purpose.** The batch is run one task at a time by the caller. Parallelism
//! here would be a way to pay twice for the same account's rate limit.

use chrono::NaiveDateTime;

use crate::sched::{ScheduledTask, MAX_PER_SWEEP};

/// What one sweep will run, and what it is leaving behind.
#[derive(Debug, Clone, PartialEq)]
pub struct DueBatch<'a> {
    /// The tasks to run now, in stored order.
    pub batch: Vec<&'a ScheduledTask>,
    /// How many due tasks were deferred to the next sweep.
    pub deferred: usize,
}

impl DueBatch<'_> {
    /// How many tasks this sweep will run.
    pub fn len(&self) -> usize {
        self.batch.len()
    }

    /// True when there is nothing to do.
    pub fn is_empty(&self) -> bool {
        self.batch.is_empty()
    }
}

/// Select the due tasks, capped at [`MAX_PER_SWEEP`].
///
/// The cap is applied **after** filtering, so the deferred count is the true remainder
/// rather than "however many rows there were".
pub fn select_due(tasks: &[ScheduledTask], now: NaiveDateTime) -> DueBatch<'_> {
    let due: Vec<&ScheduledTask> = tasks.iter().filter(|task| task.is_due(now)).collect();
    let deferred = due.len().saturating_sub(MAX_PER_SWEEP);
    DueBatch {
        batch: due.into_iter().take(MAX_PER_SWEEP).collect(),
        deferred,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use chrono::Duration;

    fn task(id: usize, due_at: Option<NaiveDateTime>) -> ScheduledTask {
        ScheduledTask {
            id: format!("t{id}"),
            user_id: "u1".into(),
            name: format!("task {id}"),
            prompt: Some("do it".into()),
            schedule: "0 9 * * *".into(),
            provider: None,
            model: Some("gpt-4o".into()),
            enabled: true,
            next_run_at: due_at,
        }
    }

    /// **The invariant.** At most twenty tasks run per sweep and the remainder is reported,
    /// so a backlog is visible rather than looking like a series of failures.
    #[test]
    fn a_sweep_runs_at_most_twenty_and_reports_the_remainder() {
        let now = chrono::DateTime::UNIX_EPOCH.naive_utc();
        let tasks: Vec<ScheduledTask> = (0..25).map(|id| task(id, Some(now))).collect();
        let batch = select_due(&tasks, now);
        assert_eq!(batch.len(), MAX_PER_SWEEP);
        assert_eq!(batch.deferred, 5);

        // Exactly at the cap: no deferral.
        let exactly: Vec<ScheduledTask> = (0..20).map(|id| task(id, Some(now))).collect();
        assert_eq!(select_due(&exactly, now).deferred, 0);
        // One task 30s in the future is not due.
        let early = vec![task(0, Some(now)), task(1, Some(now + Duration::seconds(30)))];
        let batch = select_due(&early, now);
        assert_eq!(batch.len(), 1);
        assert_eq!(batch.batch[0].id, "t0");
    }

    /// An empty selection is `empty`, and a disabled task is never selected however overdue.
    #[test]
    fn a_disabled_task_is_never_selected() {
        let now = chrono::DateTime::UNIX_EPOCH.naive_utc();
        let mut disabled = task(0, Some(now - Duration::hours(1)));
        disabled.enabled = false;
        assert!(select_due(&[disabled], now).is_empty());
        assert!(select_due(&[], now).is_empty());
    }
}
