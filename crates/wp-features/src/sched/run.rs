//! Running one task, and recording what happened — including when nothing could run.
//!
//! ## Why every attempt advances the schedule
//!
//! A missing model, an unreadable prompt and a dead provider all produce the **same**
//! recorded outcome: `last_status: failed`, `last_error` saying why, and `next_run_at`
//! advanced to the next cron occurrence. That is the whole point of the function.
//!
//! The alternative — skipping a task that cannot run — is indistinguishable from a working
//! task that has nothing to do, and the row stays due, so the sweep retries every minute
//! forever: 1440 recorded non-events a day, no signal about the misconfiguration, and a
//! provider hit on every one of the tasks that *can* run because the sweep is busy on the
//! one that cannot.
//!
//! ## Why the answer is truncated here
//!
//! `last_output` is a preview for a list view, not the run's transcript, and a scheduled
//! task's reply can be thousands of tokens. The first 4 KB is enough to answer "did this
//! work and roughly what did it say".

use chrono::NaiveDateTime;
use wp_types::{ChatRequest, Message, MessageContent, MessageRole};

use crate::cron::next_cron_time;
use crate::sched::{ScheduledTask, TaskUpdate};
use crate::ChatExecutor;

/// How much of the answer is kept on the row.
pub const MAX_OUTPUT_CHARS: usize = 4_000;

/// The user agent that makes a scheduler's request rows distinguishable.
pub const USER_AGENT: &str = "waypoint-task-scheduler";

/// Run one task and record what happened.
///
/// The three early failures are **recorded failures that still advance the schedule**, which
/// is why they are not `Err` and why the caller has nothing to branch on: every path returns
/// an update to write.
pub async fn run_task<E: ChatExecutor>(
    executor: &E,
    task: &ScheduledTask,
    now: NaiveDateTime,
) -> TaskUpdate {
    let next = next_cron_time(&task.schedule, now);
    let Some(prompt) = task.prompt.as_deref() else {
        return TaskUpdate::failed(
            "The stored prompt could not be read. \
             Re-save the task to rewrite it with the current key.",
            now,
            next,
        );
    };
    let Some(model) = task.model.as_deref() else {
        // The prompt is the point of the task and the model is the only thing that can run
        // it, so this is a failure of the configuration, reported once per occurrence.
        return TaskUpdate::failed(
            "No model is set on this task, so there was nothing to run it on. \
             Edit the task and pick one.",
            now,
            next,
        );
    };

    let request = ChatRequest {
        model: model.to_owned(),
        messages: vec![Message {
            role: MessageRole::User,
            content: MessageContent::Text(prompt.to_owned()),
            name: None,
            tool_call_id: None,
            tool_calls: None,
        }],
        // Never streamed: a scheduled run has no reader waiting for deltas.
        stream: Some(false),
        ..ChatRequest::default()
    };

    match executor.run_turn(request).await {
        Ok(response) => TaskUpdate::succeeded(truncate(&response.content), now, next),
        // A provider failure is recorded, not propagated: the next occurrence gets its own
        // chance, and a task that fails every time shows a rising `failure_count`.
        Err(err) => TaskUpdate::failed(err.message().to_owned(), now, next),
    }
}

/// Keep the first [`MAX_OUTPUT_CHARS`] characters, on a boundary.
fn truncate(text: &str) -> String {
    text.chars().take(MAX_OUTPUT_CHARS).collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ExecError;
    use std::sync::Mutex;
    use wp_types::{FinishReason, TokenUsage};

    struct Scripted {
        reply: Result<String, String>,
        seen: Mutex<Vec<ChatRequest>>,
    }

    impl Scripted {
        fn new(reply: Result<&str, &str>) -> Self {
            Self {
                reply: reply.map(str::to_owned).map_err(str::to_owned),
                seen: Mutex::new(Vec::new()),
            }
        }
    }

    impl ChatExecutor for Scripted {
        async fn run_turn(&self, request: ChatRequest) -> Result<wp_types::ChatResponse, ExecError> {
            self.seen.lock().unwrap().push(request.clone());
            match &self.reply {
                Ok(content) => Ok(wp_types::ChatResponse {
                    id: "r1".into(),
                    provider: wp_types::ProviderName::Openai,
                    model: request.model,
                    content: content.clone(),
                    finish_reason: FinishReason::Stop,
                    usage: TokenUsage::new(10, 5),
                    latency_ms: 12,
                    tool_calls: None,
                }),
                Err(message) => Err(ExecError::new(message.clone())),
            }
        }
    }

    fn task(model: Option<&str>, prompt: Option<&str>) -> ScheduledTask {
        ScheduledTask {
            id: "t1".into(),
            user_id: "u1".into(),
            name: "Morning brief".into(),
            prompt: prompt.map(str::to_owned),
            schedule: "0 9 * * *".into(),
            provider: None,
            model: model.map(str::to_owned),
            enabled: true,
            next_run_at: Some(chrono::DateTime::UNIX_EPOCH.naive_utc()),
        }
    }

    fn now() -> NaiveDateTime {
        chrono::NaiveDate::from_ymd_opt(2026, 3, 2)
            .unwrap()
            .and_hms_opt(9, 0, 30)
            .unwrap()
    }

    /// **The invariant.** A missing model is a RECORDED failure that still advances
    /// `next_run_at` — not a silent skip, which would retry every minute forever.
    #[tokio::test]
    async fn a_missing_model_is_a_recorded_failure_that_advances_the_schedule() {
        let executor = Scripted::new(Err("should not be called"));
        let update = run_task(&executor, &task(None, Some("prompt")), now()).await;
        assert!(!update.is_success());
        assert_eq!(update.status, crate::sched::STATUS_FAILED);
        assert!(update.error.unwrap().contains("No model is set on this task"));
        assert_eq!(update.failure_count_delta, 1);
        assert_eq!(update.run_count_delta, 0);
        assert_eq!(update.last_run_at, now());
        // 09:00:30 is past 09:00, so the next occurrence is tomorrow.
        assert_eq!(
            update.next_run_at,
            Some(
                chrono::NaiveDate::from_ymd_opt(2026, 3, 3)
                    .unwrap()
                    .and_hms_opt(9, 0, 0)
                    .unwrap()
            )
        );
        assert!(executor.seen.lock().unwrap().is_empty(), "no provider call was made");
    }

    /// An unreadable prompt is the same shape of failure, and a provider error is recorded
    /// rather than propagated.
    #[tokio::test]
    async fn an_unreadable_prompt_and_a_provider_error_are_both_recorded() {
        let executor = Scripted::new(Err("should not be called"));
        let update = run_task(&executor, &task(Some("gpt-4o"), None), now()).await;
        assert!(update.error.unwrap().contains("could not be read"));
        assert!(update.next_run_at.is_some(), "the schedule still advances");

        let failing = Scripted::new(Err("upstream 503"));
        let update = run_task(&failing, &task(Some("gpt-4o"), Some("prompt")), now()).await;
        assert!(!update.is_success());
        assert_eq!(update.error.as_deref(), Some("upstream 503"));
        assert!(update.next_run_at.is_some());
    }

    /// A successful run keeps a truncated answer and advances the schedule; the request is
    /// never streamed and carries the prompt as a user turn.
    #[tokio::test]
    async fn a_successful_run_keeps_a_truncated_answer() {
        let long = "x".repeat(MAX_OUTPUT_CHARS + 100);
        let executor = Scripted::new(Ok(&long));
        let update = run_task(&executor, &task(Some("gpt-4o"), Some("summarise")), now()).await;
        assert!(update.is_success());
        assert_eq!(
            update.output.expect("an answer").chars().count(),
            MAX_OUTPUT_CHARS
        );
        assert_eq!(update.run_count_delta, 1);
        assert_eq!(update.failure_count_delta, 0);

        let seen = executor.seen.lock().unwrap();
        assert_eq!(seen[0].stream, Some(false));
        assert_eq!(seen[0].model, "gpt-4o");
        assert_eq!(
            seen[0].messages[0].content,
            MessageContent::Text("summarise".into())
        );
    }
}
