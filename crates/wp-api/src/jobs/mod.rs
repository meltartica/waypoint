//! The once-only timers: what `WAYPOINT_ROLE=worker` owns.
//!
//! `startBackgroundWork()` in the TypeScript started five loops, and the split was not
//! cosmetic: a process that runs them twice pays for the same work twice, and a process
//! that runs none of them looks healthy while doing nothing. The same five are here, in
//! the same order of importance:
//!
//! | Loop | What it does | Every |
//! |---|---|---|
//! | [`prices`] | refresh the models.dev snapshot when the interval says so | 30 min check |
//! | [`tasks`] | run due scheduled tasks, at most [`tasks::MAX_PER_SWEEP`] a sweep | 60 s |
//! | [`sessions`] | delete expired sessions and trim the revoked tail | 6 h |
//! | [`credentials`] | alert on a credential expiring inside 24 h | 6 h |
//! | [`oidc`] | delete spent `OidcState` and `LoginTicket` rows | 15 min |
//!
//! The per-replica cache sweep is [`cache`] and belongs to the **API** role, not here: it
//! sweeps the prompt cache of the process that serves the requests, and a worker's own
//! cache is empty by construction.
//!
//! ## No leases
//!
//! The TypeScript held a Redis lease around each loop, because two replicas would
//! otherwise both refresh prices or both run the same task. The Rust process has no
//! Redis client, and rather than adding one this port removed the need for it:
//!
//! - a price refresh is **idempotent** (an upsert of the same payload at a later instant),
//! - the two sweeps are **deletes** of rows that are past their deadline either way,
//! - and the task sweep **claims its row** with a conditional `UPDATE … WHERE
//!   next_run_at <= $now RETURNING id`, so the statement's winner runs the task and a
//!   loser sees zero rows and moves on.
//!
//! The cost of that trade is one lost occurrence after a crash instead of a retry. It
//! cannot double-charge, which is the failure a lease exists to prevent.
//!
//! ## Why a `Background` handle and not five detached tasks
//!
//! A handler that spawns a timer and forgets it cannot be stopped, and the process then
//! exits with a loop half-way through a refresh. [`Background`] owns the handles so
//! `main` can drain on `SIGTERM`, and reports each loop's state so a worker whose loop
//! died is visible instead of answering `ok` forever.

pub mod cache;
pub mod credentials;
pub mod oidc;
pub mod prices;
pub mod sessions;
pub mod tasks;

use std::future::Future;
use std::sync::Arc;
use std::time::Duration;

use chrono::NaiveDateTime;
use serde_json::{json, Value};
use tokio::task::JoinHandle;

use crate::state::AppState;

/// How often the price snapshot is **checked**. The TypeScript capped its timer here,
/// and this is the cap: whether a check fetches anything is the interval setting's
/// decision, not the timer's.
pub const PRICE_CHECK_EVERY: Duration = Duration::from_secs(30 * 60);
/// The first price check. Late enough that a boot storm does not become a fetch storm.
pub const PRICE_CHECK_FIRST: Duration = Duration::from_secs(120);
/// The task sweep's period, and its first run: 15 seconds rather than a minute so a task
/// created a moment before the tick is not a minute late.
pub const TASK_EVERY: Duration = Duration::from_secs(60);
/// The first task sweep.
pub const TASK_FIRST: Duration = Duration::from_secs(15);
/// Session retention is measured in days, so an hourly sweep would be noise. Six hours.
pub const SESSION_EVERY: Duration = Duration::from_secs(6 * 60 * 60);
/// The first session sweep: after the boot has settled.
pub const SESSION_FIRST: Duration = Duration::from_secs(300);
/// Credential expiry is a 24-hour window, so twice a day is enough to catch it.
pub const CREDENTIAL_EVERY: Duration = Duration::from_secs(6 * 60 * 60);
/// The first credential sweep.
pub const CREDENTIAL_FIRST: Duration = Duration::from_secs(180);
/// `OIDC_SWEEP_MINUTES` in the TypeScript defaulted to 15, and a spent ticket is a replay
/// window, so this one stays frequent.
pub const OIDC_EVERY: Duration = Duration::from_secs(15 * 60);
/// The first OIDC sweep.
pub const OIDC_FIRST: Duration = Duration::from_secs(60);

/// Wall clock, in the naive UTC form the `*_at` columns use.
///
/// `DateTime<Utc>` and `NaiveDateTime` are different types for the same instant, and a
/// column read as one and written as the other shifts by the offset. One conversion, here.
pub(crate) fn now(state: &AppState) -> NaiveDateTime {
    chrono::DateTime::from_timestamp_millis(state.now_ms())
        .map(|instant| instant.naive_utc())
        .unwrap_or_default()
}

/// The running loops, and what to do with them on the way out.
pub struct Background {
    handles: Vec<(&'static str, JoinHandle<()>)>,
}

impl Background {
    /// How many loops were started.
    pub fn len(&self) -> usize {
        self.handles.len()
    }

    /// True when nothing was started, which is the API role's answer.
    pub fn is_empty(&self) -> bool {
        self.handles.is_empty()
    }

    /// The loop names, for a log line.
    pub fn names(&self) -> Vec<&'static str> {
        self.handles.iter().map(|(name, _)| *name).collect()
    }

    /// Each loop's state, as `/healthz` reports it.
    ///
    /// A finished handle is a **stopped loop**: `tokio` drops the error of a panicked task
    /// unless somebody asks, and a worker answering `{"status":"ok"}` while its scheduler
    /// is gone is the failure this field exists to make visible.
    pub fn health(&self) -> Value {
        let loops: serde_json::Map<String, Value> = self
            .handles
            .iter()
            .map(|(name, handle)| {
                let state = if handle.is_finished() {
                    "stopped"
                } else {
                    "running"
                };
                ((*name).to_owned(), Value::String(state.to_owned()))
            })
            .collect();
        let healthy = self.handles.iter().all(|(_, handle)| !handle.is_finished());
        json!({
            "status": if healthy { "ok" } else { "degraded" },
            "loops": loops,
        })
    }

    /// Abort every loop.
    ///
    /// Takes `&self` rather than `self` so a caller holding an `Arc<Background>` — the
    /// worker's health handler does — can still stop it. `JoinHandle::abort` needs no
    /// ownership, and nothing here needs to wait for the abort to land: a timer that is
    /// mid-sweep is killed at its next await point, and a sweep is idempotent.
    pub fn stop(&self) {
        for (name, handle) in &self.handles {
            handle.abort();
            tracing::debug!(loop_name = name, "the loop was stopped");
        }
    }

    /// Run until `shutdown` resolves, then abort every loop.
    ///
    /// It does **not** return early when a loop dies: the process still has another four
    /// loops and a health endpoint, and a worker that exits because one timer panicked
    /// turns a partial failure into an outage. [`Self::health`] is where that shows.
    pub async fn run(self, shutdown: impl Future<Output = ()>) {
        shutdown.await;
        tracing::info!("stopping the background loops");
        self.stop();
    }
}

/// Start every once-only loop over `state`.
pub fn start(state: Arc<AppState>) -> Background {
    let mut handles = Vec::with_capacity(5);

    let scoped = state.clone();
    handles.push(spawn("prices", PRICE_CHECK_FIRST, PRICE_CHECK_EVERY, move || {
        let state = scoped.clone();
        async move {
            let tick = prices::tick(&state).await;
            tracing::info!(outcome = %tick.message(), "the price snapshot check finished");
        }
    }));

    let scoped = state.clone();
    handles.push(spawn("tasks", TASK_FIRST, TASK_EVERY, move || {
        let state = scoped.clone();
        async move {
            let sweep = tasks::tick(&state).await;
            if sweep.due > 0 {
                tracing::info!(
                    due = sweep.due,
                    ran = sweep.ran,
                    failed = sweep.failed,
                    claimed_elsewhere = sweep.skipped,
                    "the scheduled-task sweep finished"
                );
            }
        }
    }));

    let scoped = state.clone();
    handles.push(spawn("sessions", SESSION_FIRST, SESSION_EVERY, move || {
        let state = scoped.clone();
        async move {
            let sweep = sessions::tick(&state).await;
            tracing::info!(
                revoked = sweep.revoked,
                expired_unrevoked = sweep.dead,
                trimmed = sweep.trimmed,
                "the session retention sweep finished"
            );
        }
    }));

    // One window for the whole process, created here and not inside the tick: a fresh
    // `Dedupe` per sweep would allow one alert per sweep per account, which is the
    // throttle removed rather than applied.
    let dedupe = Arc::new(wp_features::hooks::Dedupe::new(credentials::DEDUPE_WINDOW_MS));
    let scoped = state.clone();
    handles.push(spawn(
        "credentials",
        CREDENTIAL_FIRST,
        CREDENTIAL_EVERY,
        move || {
            let state = scoped.clone();
            let dedupe = dedupe.clone();
            async move {
                let delivered = credentials::tick(&state, &dedupe).await;
                if delivered > 0 {
                    tracing::info!(delivered, "credential-expiry alerts were delivered");
                }
            }
        },
    ));

    let scoped = state.clone();
    handles.push(spawn("oidc", OIDC_FIRST, OIDC_EVERY, move || {
        let state = scoped.clone();
        async move {
            let deleted = oidc::tick(&state).await;
            tracing::debug!(deleted, "the oidc sweep finished");
        }
    }));

    tracing::info!(loops = ?handles.iter().map(|(name, _)| *name).collect::<Vec<_>>(), "the background loops started");
    Background { handles }
}

/// One timer: `body` every `every`, after an initial `first` delay.
///
/// `interval_at` rather than `sleep` in a loop, so a body that ran long is followed by the
/// next tick instead of a burst of them, and `Skip` so a suspended machine does not wake
/// up to six hours of owed sweeps.
fn spawn<F, Fut>(
    name: &'static str,
    first: Duration,
    every: Duration,
    mut body: F,
) -> (&'static str, JoinHandle<()>)
where
    F: FnMut() -> Fut + Send + 'static,
    Fut: Future<Output = ()> + Send,
{
    let handle = tokio::spawn(async move {
        let mut ticker = tokio::time::interval_at(tokio::time::Instant::now() + first, every);
        ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
        loop {
            ticker.tick().await;
            body().await;
        }
    });
    (name, handle)
}
