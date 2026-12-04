//! `health_checks`: the 90-day uptime history behind the public health page.
//!
//! Four facts about this table decide how it must be written:
//!
//! - **Samples are throttled.** The page is public and unauthenticated, so a sample per
//!   page view would let anyone grow the table; the writer records at most one row per
//!   interval.
//! - **The history is pruned.** 90 days is the window the page shows, and a row older
//!   than that is invisible weight.
//! - **`/healthz` does not touch it.** Liveness is counters and a replica name with no
//!   database access at all, so a database outage cannot make the liveness probe fail and
//!   restart a healthy process.
//! - **There are four columns, not two.** The dashboard is two documents, `/console` and
//!   `/chat`, served from separate bundles: either can be broken while the API answers.
//!   `console_status` and `chat_status` carry their own observation, and `unknown` - not
//!   `down` - is what a row written before the split says about them, because a column that
//!   was never probed is not evidence of an outage.
//!
//! Every status is text so a new state (`degraded`) needs no migration, and so a row records
//! what was observed rather than what a code path thought it should be.

use chrono::NaiveDateTime;
use sqlx::FromRow;

/// One row of `health_checks`.
#[derive(Debug, Clone, FromRow)]
pub struct HealthCheckRow {
    /// Row id.
    pub id: String,
    /// Observed API status.
    pub api_status: String,
    /// Observed database status.
    pub db_status: String,
    /// Observed status of the console document.
    pub console_status: String,
    /// Observed status of the chat document.
    pub chat_status: String,
    /// When the sample was taken.
    pub created_at: NaiveDateTime,
}

impl HealthCheckRow {
    /// True when both halves of the API probe succeeded.
    ///
    /// Both, because either alone is a misleading green: an API that answers while the
    /// database is unreachable cannot serve a request, and a database that answers while
    /// the API cannot is not a working gateway. The two page columns are deliberately
    /// excluded: a broken dashboard does not stop the gateway from serving its callers,
    /// so folding them in would page an operator for a cosmetic outage.
    #[must_use]
    pub fn is_healthy(&self) -> bool {
        self.api_status == "ok" && self.db_status == "ok"
    }

    /// True when both dashboard documents answered.
    #[must_use]
    pub fn pages_are_up(&self) -> bool {
        self.console_status == "ok" && self.chat_status == "ok"
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn check(api: &str, db: &str, console: &str, chat: &str) -> HealthCheckRow {
        HealthCheckRow {
            id: "h1".into(),
            api_status: api.into(),
            db_status: db.into(),
            console_status: console.into(),
            chat_status: chat.into(),
            created_at: crate::test_support::epoch(),
        }
    }

    /// A half-healthy sample is not healthy. Reporting green on an API-only probe is how a
    /// page shows 100% uptime for a gateway that could not answer.
    #[test]
    fn a_half_healthy_sample_is_not_healthy() {
        assert!(check("ok", "ok", "ok", "ok").is_healthy());
        assert!(!check("ok", "error", "ok", "ok").is_healthy());
        assert!(!check("error", "ok", "ok", "ok").is_healthy());
    }

    /// A broken dashboard does not stop inference, so it is not a gateway outage.
    #[test]
    fn a_broken_page_is_not_a_gateway_outage() {
        let row = check("ok", "ok", "down", "down");
        assert!(row.is_healthy());
        assert!(!row.pages_are_up());
    }

    /// One page down is enough: the two are separate documents, so "chat answers" says
    /// nothing about the console.
    #[test]
    fn one_broken_page_is_not_both_pages_up() {
        assert!(!check("ok", "ok", "ok", "unknown").pages_are_up());
        assert!(!check("ok", "ok", "down", "ok").pages_are_up());
        assert!(check("ok", "ok", "ok", "ok").pages_are_up());
    }
}
