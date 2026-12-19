//! The key seams: resolve a digest, resolve a role, apply the per-key policy.
//!
//! `requireCaller` (see [`crate::middleware::protocol_auth`]) takes three trait objects
//! so its **ordering** is provable offline. This file supplies the production three.
//!
//! ## The policy, and the one gate that is deliberately not here
//!
//! `AGENTS.md` §6 lists five per-key refusals in order: budget → rate limit →
//! `allowedModels` → schedule → concurrency. Three are decided here:
//!
//! - **Rate limit**: `GatewayKey.rateLimits`, enforced in-process. There is no
//!   rate-limit table in the schema, and there was none in the TS either — it kept a
//!   `Map` per key and called it a window. Sharing it needs Redis, which is a trade
//!   nobody has made.
//! - **Schedule**: `GatewayKey.schedule`, an enabled flag plus allowed hours and days
//!   on the server's own clock. A key outside its window is refused with the sentence
//!   an operator needs.
//! - **Concurrency**: `maxSessions`, claimed by the middleware on the same predicate
//!   the global cap uses ([`crate::middleware::generation`]).
//!
//! And two are **not**:
//!
//! - **Budget** is injected as [`BudgetGate`]. Its inputs are a spend sum for three
//!   scopes and a cached TTL ([`wp_admin::budgets`]), and the cache is a mutable
//!   global this seam would have to own across requests. Wiring it here would put a
//!   spend read on the hot path of every request without the cache that makes it
//!   acceptable. The default [`NoBudget`] allows everything, and the gap is named in
//!   the report rather than hidden behind a silent `Allow`.
//! - **`allowedModels`** cannot be decided before the body is parsed, so it belongs to
//!   the route that parses it — which is where the TS put it too. A key restricted to
//!   two models is a 403 `model_not_allowed` from the handler, in the caller's own
//!   envelope.

use std::collections::HashMap;
use std::sync::{Arc, Mutex};

use chrono::{Datelike, NaiveDateTime, Timelike};
use futures::future::BoxFuture;
use wp_db::models::gateway_key::GatewayKeyRow;

use crate::error::ApiError;
use crate::middleware::protocol_auth::{KeyPolicy, PolicyInput, PolicyVerdict};

/// A budget check, injected so the hot path does not own a spend cache.
pub trait BudgetGate: Send + Sync {
    /// The verdict for one key. `Allow` when the key has no budget.
    fn check<'a>(&'a self, key: &'a GatewayKeyRow, now: NaiveDateTime) -> BoxFuture<'a, PolicyVerdict>;
}

/// A key with no budget, which is the state of every key until one is set.
#[derive(Debug, Default, Clone, Copy)]
pub struct NoBudget;

impl BudgetGate for NoBudget {
    fn check<'a>(&'a self, _key: &'a GatewayKeyRow, _now: NaiveDateTime) -> BoxFuture<'a, PolicyVerdict> {
        Box::pin(async { PolicyVerdict::Allow })
    }
}

/// One key's window counter.
#[derive(Debug, Clone, Copy)]
struct Window {
    /// When the current window opened, Unix seconds.
    started_at: i64,
    /// How many requests it has admitted.
    used: u32,
}

/// The in-process rate-limit counters.
///
/// Per **process**, which is the documented semantic the TS had: with N replicas a
/// key's effective ceiling is N times its limit. Sharing it needs Redis on every
/// request, which is a worse trade than over-admitting.
#[derive(Debug, Default)]
pub struct RateWindows {
    windows: Mutex<HashMap<String, Window>>,
}

impl RateWindows {
    /// An empty set.
    pub fn new() -> Self {
        Self::default()
    }

    /// Admit or refuse one request for `key_id`.
    ///
    /// The window is fixed, not sliding: `requests` per `window` seconds, reset when it
    /// expires. A sliding window needs a timestamp per request, which is a memory
    /// proportional to traffic for an accuracy nobody asked for.
    pub fn admit(&self, key_id: &str, requests: u32, window_secs: i64, now_secs: i64) -> bool {
        if requests == 0 || window_secs <= 0 {
            return true;
        }
        let mut windows = self.windows.lock().unwrap_or_else(|poison| poison.into_inner());
        let entry = windows.entry(key_id.to_owned()).or_insert(Window {
            started_at: now_secs,
            used: 0,
        });
        if now_secs.saturating_sub(entry.started_at) >= window_secs {
            // A new window: the old count is not inherited, which is why a lowered
            // limit takes effect at the next window rather than after a reset.
            entry.started_at = now_secs;
            entry.used = 0;
        }
        if entry.used >= requests {
            return false;
        }
        entry.used += 1;
        true
    }

    /// How many keys are being tracked. Counters only, never ids.
    pub fn tracked_keys(&self) -> usize {
        self.windows
            .lock()
            .unwrap_or_else(|poison| poison.into_inner())
            .len()
    }

    /// Forget one key, so an edited policy starts clean rather than inheriting an old
    /// count.
    pub fn reset(&self, key_id: &str) {
        self.windows
            .lock()
            .unwrap_or_else(|poison| poison.into_inner())
            .remove(key_id);
    }
}

/// The production policy: budget → rate limit → schedule.
pub struct DefaultKeyPolicy {
    budgets: Arc<dyn BudgetGate>,
    windows: Arc<RateWindows>,
}

impl DefaultKeyPolicy {
    /// Build it over a budget gate and the shared counters.
    pub fn new(budgets: Arc<dyn BudgetGate>, windows: Arc<RateWindows>) -> Self {
        Self { budgets, windows }
    }

    /// The documented default: no budget gate, fresh counters.
    pub fn without_budget() -> Self {
        Self::new(Arc::new(NoBudget), Arc::new(RateWindows::new()))
    }
}

impl KeyPolicy for DefaultKeyPolicy {
    fn evaluate<'a>(
        &'a self,
        key: &'a GatewayKeyRow,
        input: &'a PolicyInput<'a>,
    ) -> BoxFuture<'a, PolicyVerdict> {
        Box::pin(async move {
            let now = chrono::Local::now().naive_local();
            // 1. Budget, only on generation paths: /models and /health never bill.
            let mut warning = None;
            if crate::middleware::generation::is_generation_path(input.path) {
                match self.budgets.check(key, now).await {
                    PolicyVerdict::Refuse(err) => return PolicyVerdict::Refuse(err),
                    PolicyVerdict::Warn(value) => warning = Some(value),
                    PolicyVerdict::Allow => {}
                }
            }
            // 2. Rate limit, from the row.
            if let Some(limit) = key.rate_limits.value() {
                let window_secs = window_seconds(&limit.window);
                if !self.windows.admit(&key.id, limit.requests, window_secs, now.and_utc().timestamp()) {
                    return PolicyVerdict::Refuse(ApiError::rate_limited(
                        "rate_limit_exceeded",
                        format!(
                            "This key is limited to {} requests per {}.",
                            limit.requests, limit.window
                        ),
                        Some(window_secs.max(1) as u64),
                    ));
                }
            }
            // 3. Schedule, on the server's own clock.
            if let Some(schedule) = key.schedule.value() {
                if schedule.enabled && !within_schedule(schedule, &now) {
                    return PolicyVerdict::Refuse(ApiError::forbidden(
                        "rate_limit_exceeded",
                        "This key is outside its allowed schedule.",
                    ));
                }
            }
            match warning {
                Some(value) => PolicyVerdict::Warn(value),
                None => PolicyVerdict::Allow,
            }
        })
    }
}

/// Whether `now` falls inside the schedule's allowed hours and days.
///
/// An **empty** list means "every" for that dimension, not "none": an operator who
/// sets hours but no days wants every day, and reading the empty list as a denial
/// would lock the key out the moment half a window was configured.
pub fn within_schedule(schedule: &wp_db::models::gateway_key::KeySchedule, now: &NaiveDateTime) -> bool {
    let hour_ok = schedule.hours.is_empty() || schedule.hours.contains(&(now.hour() as u8));
    // `0` and `7` both mean Sunday, as the scheduler's day numbering already accepts.
    let weekday = now.weekday().num_days_from_sunday() as u8;
    let day_ok = schedule.days.is_empty()
        || schedule.days.contains(&weekday)
        || (weekday == 0 && schedule.days.contains(&7));
    hour_ok && day_ok
}

/// A window spelling (`"1m"`, `"60s"`, `"1h"`) as seconds.
///
/// Unknown text falls back to a minute rather than zero: a zero window would make
/// [`RateWindows::admit`] allow everything, which is the "control with no reader"
/// failure mode with extra steps.
pub fn window_seconds(spelling: &str) -> i64 {
    let trimmed = spelling.trim().to_ascii_lowercase();
    let numeric: String = trimmed.chars().filter(char::is_ascii_digit).collect();
    // No digits at all is a malformed window, and a minute is the documented fallback.
    let Ok(value) = numeric.parse::<i64>() else {
        return 60;
    };
    let multiplier = if trimmed.ends_with('h') {
        3_600
    } else if trimmed.ends_with('m') {
        60
    } else {
        1
    };
    (value.max(1) * multiplier).max(1)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn now() -> NaiveDateTime {
        // 2026-01-05 is a Monday, 09:30 server-local.
        chrono::NaiveDate::from_ymd_opt(2026, 1, 5)
            .expect("date")
            .and_hms_opt(9, 30, 0)
            .expect("time")
    }

    /// The fixed window admits exactly `requests` and then refuses, and a new window
    /// resets rather than inheriting the old count.
    #[test]
    fn a_rate_window_admits_its_limit_and_resets_on_the_next_window() {
        let windows = RateWindows::new();
        assert!(windows.admit("k", 2, 60, 1_000));
        assert!(windows.admit("k", 2, 60, 1_001));
        assert!(!windows.admit("k", 2, 60, 1_002), "the third is refused");
        assert!(windows.admit("k", 2, 60, 1_060), "a new window admits again");
        assert_eq!(windows.tracked_keys(), 1);
        windows.reset("k");
        assert_eq!(windows.tracked_keys(), 0, "an edited policy starts clean");
    }

    /// A malformed window is a minute, never zero: a zero window would make the limiter
    /// allow everything, which is a control that reads as configured and does nothing.
    #[test]
    fn a_malformed_window_is_a_minute_and_never_zero() {
        assert_eq!(window_seconds("60s"), 60);
        assert_eq!(window_seconds("1m"), 60);
        assert_eq!(window_seconds("1h"), 3_600);
        assert_eq!(window_seconds("nonsense"), 60);
        assert!(window_seconds("") > 0);
    }

    /// An empty dimension means every, not none. Reading it as a denial locks a key
    /// out the moment its schedule is half filled in.
    #[test]
    fn an_empty_schedule_dimension_means_every() {
        use wp_db::models::gateway_key::KeySchedule;
        let all = KeySchedule { enabled: true, hours: vec![], days: vec![], };
        assert!(within_schedule(&all, &now()));

        let office_hours = KeySchedule { enabled: true, hours: vec![9, 17], days: vec![], };
        assert!(within_schedule(&office_hours, &now()));
        let closed = KeySchedule { enabled: true, hours: vec![22], days: vec![], };
        assert!(!within_schedule(&closed, &now()));

        // Monday = 1, and 7 is Sunday's other spelling.
        let mondays = KeySchedule { enabled: true, hours: vec![], days: vec![1], };
        assert!(within_schedule(&mondays, &now()));
        let sundays = KeySchedule { enabled: true, hours: vec![], days: vec![7], };
        assert!(!within_schedule(&sundays, &now()));
    }
}
