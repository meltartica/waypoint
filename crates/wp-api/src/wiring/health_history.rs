//! The 90-day uptime history behind `/health`.
//!
//! ## The page needs a value per day, not a list of samples
//!
//! `apps/web/src/pages/Health.tsx` computes "uptime percent" as
//! `history.filter(day => day === "ok").length / history.length` and draws one bar per entry,
//! so the array must have exactly one entry per day in the window, `"unknown"` for a day
//! nobody sampled. Returning only the days that have rows would make a gateway that was down
//! for a week look 100% up, because the days it was down have no rows to count.
//!
//! ## Sampling is throttled, and the write is not awaited by the page
//!
//! The stack polls this table from the dashboard and from uptime checks, so a row per request
//! would grow the table by the request rate. One row per interval is enough to answer "was it
//! up", and the interval comes from `HEALTH_SAMPLE_INTERVAL_MS` (default five minutes).
//!
//! The throttle lives in `due` rather than in a conditional INSERT so it can be tested, and so
//! the two things it decides - "write a row" and "probe the pages" - cannot disagree: both keys
//! of the sample are written by one insert, and probing on a different schedule would store two
//! pages from one minute next to an API status from another.
//!
//! ## A failed write is not a failed health answer
//!
//! If the insert fails the database is already the thing that is broken, and the page still has
//! to render `db: down`. So `record` answers whether it wrote, and the caller ignores the
//! distinction: the status it reports comes from its own ping.
//!
//! ## Four columns, four histories
//!
//! `api_status`, `db_status`, `console_status` and `chat_status` are sampled together because
//! they share one page and one bar chart. The two page columns were added when chat became its
//! own document: it can be broken while the console and the API are fine, and a single "site"
//! bar would hide exactly that.

use chrono::{Duration, NaiveDate, NaiveDateTime};
use sqlx::PgPool;

use super::page_probe::PageStatus;

/// Days the history covers, matching the TS `HEALTH_HISTORY_DAYS`.
pub const HISTORY_DAYS: i64 = 90;

/// The status recorded for a day with no sample.
pub const UNKNOWN: &str = "unknown";

/// Last status of each day, newest row of that day winning.
///
/// `array_agg(... ORDER BY created_at DESC)[1]` rather than a window function: this is a 90-day
/// aggregate over an indexed column, and the aggregate reads each day's rows once.
const READ_SQL: &str = "SELECT to_char(date_trunc('day', created_at), 'YYYY-MM-DD') AS day, \
     (array_agg(api_status ORDER BY created_at DESC))[1] AS api, \
     (array_agg(db_status ORDER BY created_at DESC))[1] AS database, \
     (array_agg(console_status ORDER BY created_at DESC))[1] AS console, \
     (array_agg(chat_status ORDER BY created_at DESC))[1] AS chat \
     FROM health_checks WHERE created_at >= $1 GROUP BY 1 ORDER BY 1 ASC";

/// The newest row, as far as the throttle and the two page columns are concerned.
///
/// Explicit columns, never `SELECT *`: `console_status` and `chat_status` are snake_case in the
/// table, and a row struct that does not name a column survives a `SELECT *` right up until the
/// first row arrives, then fails with "no column found for name".
const LATEST_SQL: &str = "SELECT created_at, console_status, chat_status FROM health_checks \
     ORDER BY created_at DESC LIMIT 1";

/// `created_at` carries a database default, so the row only names its own facts.
const INSERT_SQL: &str = "INSERT INTO health_checks \
     (id, api_status, db_status, console_status, chat_status) VALUES ($1, $2, $3, $4, $5)";

const PRUNE_SQL: &str = "DELETE FROM health_checks WHERE created_at < $1";

/// One sampled day.
#[derive(sqlx::FromRow)]
pub struct Day {
    /// The day, `YYYY-MM-DD`.
    pub day: String,
    /// The API's status as last sampled that day.
    pub api: String,
    /// The database's status as last sampled that day.
    pub database: String,
    /// The console document's status as last sampled that day.
    pub console: String,
    /// The chat document's status as last sampled that day.
    pub chat: String,
}

/// Every history, oldest first, one entry per day.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct History {
    /// The API's status per day.
    pub api: Vec<String>,
    /// The database's status per day.
    pub database: Vec<String>,
    /// The console document's status per day.
    pub console: Vec<String>,
    /// The chat document's status per day.
    pub chat: Vec<String>,
}

impl History {
    /// Every day unknown - what a database that cannot be read leaves the page with.
    pub fn empty(days: i64) -> Self {
        let width = usize::try_from(days.max(0)).unwrap_or(0);
        let blank = vec![UNKNOWN.to_owned(); width];
        Self {
            api: blank.clone(),
            database: blank.clone(),
            console: blank.clone(),
            chat: blank,
        }
    }

    /// How many days were actually up: the figure the page prints as a percentage.
    pub fn up_count(&self) -> usize {
        self.api.iter().filter(|day| day.as_str() == PageStatus::OK).count()
    }

    /// How many days the window holds.
    pub fn len(&self) -> usize {
        self.api.len()
    }

    /// Whether the window is empty, which only a non-positive day count produces.
    pub fn is_empty(&self) -> bool {
        self.api.is_empty()
    }
}

/// The newest sample, for the throttle and for the page columns between samples.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Latest {
    /// When it was written.
    pub at: NaiveDateTime,
    /// The console document's last known status.
    pub console: String,
    /// The chat document's last known status.
    pub chat: String,
}

impl Latest {
    /// The two page statuses, as the page column reports them.
    pub fn pages(&self) -> PageStatus {
        PageStatus { console: self.console.clone(), chat: self.chat.clone() }
    }
}

/// Fill the window from the sampled days, oldest first.
///
/// `today` is passed in rather than read here so a test can pin it: a function that calls
/// `Utc::now()` internally can only be tested on the day it is run.
pub fn fill(sampled: &[Day], today: NaiveDate, days: i64) -> History {
    let span = days.max(0);
    let mut history = History::empty(span);
    for offset in (0..span).rev() {
        let Some(date) = today.checked_sub_signed(Duration::days(offset)) else {
            continue;
        };
        let key = date.format("%Y-%m-%d").to_string();
        let Some(sample) = sampled.iter().find(|row| row.day == key) else {
            continue;
        };
        if let Ok(slot) = usize::try_from(span - 1 - offset) {
            if slot < history.api.len() {
                history.api[slot] = sample.api.clone();
                history.database[slot] = sample.database.clone();
                history.console[slot] = sample.console.clone();
                history.chat[slot] = sample.chat.clone();
            }
        }
    }
    history
}

/// Read the window ending at `today`.
pub async fn read(pool: &PgPool, today: NaiveDate, days: i64) -> Result<History, String> {
    let since = cut_off(today, days);
    let sampled = sqlx::query_as::<_, Day>(READ_SQL)
        .bind(since)
        .fetch_all(pool)
        .await
        .map_err(|error| error.to_string())?;
    Ok(fill(&sampled, today, days))
}

/// The newest sample, or `None` when the table is empty.
pub async fn latest(pool: &PgPool) -> Result<Option<Latest>, String> {
    #[derive(sqlx::FromRow)]
    struct Row {
        created_at: NaiveDateTime,
        console_status: String,
        chat_status: String,
    }
    let row = sqlx::query_as::<_, Row>(LATEST_SQL)
        .fetch_optional(pool)
        .await
        .map_err(|error| error.to_string())?;
    Ok(row.map(|row| Latest {
        at: row.created_at,
        console: row.console_status,
        chat: row.chat_status,
    }))
}

/// Whether a sample is due.
///
/// Pure, so the interval arithmetic is testable without a clock or a pool: a first run is always
/// due, and an interval of zero or less samples every time rather than never.
pub fn due(latest: Option<&Latest>, now: NaiveDateTime, interval_ms: i64) -> bool {
    match latest {
        None => true,
        Some(latest) => {
            now.signed_duration_since(latest.at).num_milliseconds() >= interval_ms.max(0)
        }
    }
}

/// Write a sample and prune past the window.
///
/// Answers whether a row was written. A caller that ignores the answer is right to: a failed
/// write means the database is down, which is what the caller is about to report anyway.
pub async fn record(
    pool: &PgPool,
    database: &str,
    pages: &PageStatus,
    now: NaiveDateTime,
) -> Result<bool, String> {
    sqlx::query(INSERT_SQL)
        .bind(uuid::Uuid::new_v4().to_string())
        .bind("ok")
        .bind(database)
        .bind(&pages.console)
        .bind(&pages.chat)
        .execute(pool)
        .await
        .map_err(|error| error.to_string())?;
    // Pruned in the same pass: a table nobody prunes is a table that grows forever, and this
    // is the only code that writes to it.
    sqlx::query(PRUNE_SQL)
        .bind(cut_off(now.date(), HISTORY_DAYS))
        .execute(pool)
        .await
        .map_err(|error| error.to_string())?;
    Ok(true)
}

/// Midnight `days` before `today`, so "the last 90 days" includes today.
fn cut_off(today: NaiveDate, days: i64) -> NaiveDateTime {
    today
        .checked_sub_signed(Duration::days(days.max(0) - 1))
        .unwrap_or(today)
        .and_hms_opt(0, 0, 0)
        .unwrap_or_else(|| today.and_hms_opt(0, 0, 0).expect("midnight exists"))
}

#[cfg(test)]
mod tests;
