//! Read-only usage aggregation over `requests`, which is the single source of truth for
//! gateway usage.
//!
//! Ported from `apps/api/src/services/analytics.ts` and `billing.ts`. The retired
//! `token_logs` table was never written, so there is exactly one place usage comes from.
//!
//! ## `tokens` is input + output, and cache tokens are separate
//!
//! Provider cache tokens are reported **separately** and never folded into the headline
//! number: OpenAI's `prompt_tokens` already includes cached tokens while Anthropic's
//! `input_tokens` excludes cache reads, so summing them would double-count one family and
//! inflate the figure. [`tokens::Totals`] carries both, and
//! [`tokens::cache_read_share`] documents which way its bias points.
//!
//! ## Nothing here is range-filtered by accident
//!
//! [`Range`] is the only thing that decides a window, and it is passed explicitly. A
//! total that silently depended on a range selector elsewhere in the app would be
//! misread, which is why `Range::Total` exists as a first-class choice rather than as
//! "no filter".

pub mod csv;
pub mod requests;
pub mod tokens;

use chrono::{Duration, NaiveDateTime};

pub use csv::{csv_header, csv_row, csv_value, export_columns, ExportKind};
pub use requests::{
    shape_page, Cursor, CursorDirection, LoggedRequest, NameIndex, PageMeta, RequestItem,
    RequestPage, TOTAL_CAP,
};
pub use tokens::{cache_read_share, totals, Totals};

/// A window selector for usage.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Range {
    /// The last 24 hours, bucketed by hour.
    Hours,
    /// The last 30 days, bucketed by day.
    Days,
    /// The last 365 days, bucketed by month.
    Months,
    /// Everything, collapsed to one bucket.
    Total,
}

/// How a series is bucketed.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum BucketUnit {
    /// `date_trunc('hour')`.
    Hour,
    /// `date_trunc('day')`.
    Day,
    /// `date_trunc('month')`.
    Month,
}

impl BucketUnit {
    /// The spelling Postgres' `date_trunc` takes, so the caller never hand-writes it.
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Hour => "hour",
            Self::Day => "day",
            Self::Month => "month",
        }
    }
}

impl Range {
    /// Every range, in the order the selector shows them.
    pub const ALL: [Range; 4] = [Range::Hours, Range::Days, Range::Months, Range::Total];

    /// The query-string spelling.
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Hours => "hours",
            Self::Days => "days",
            Self::Months => "months",
            Self::Total => "total",
        }
    }

    /// Parse a query-string value. An unknown range is `None` rather than a default,
    /// because silently showing 24 hours to someone who asked for a year is worse than a
    /// 400.
    pub fn parse(value: &str) -> Option<Self> {
        Self::ALL
            .into_iter()
            .find(|range| range.as_str() == value)
    }

    /// How this range is bucketed.
    pub const fn unit(self) -> BucketUnit {
        match self {
            Self::Hours => BucketUnit::Hour,
            Self::Days => BucketUnit::Day,
            Self::Months | Self::Total => BucketUnit::Month,
        }
    }

    /// The inclusive start of the window.
    pub fn since(self, now: NaiveDateTime) -> NaiveDateTime {
        match self {
            Self::Hours => now - Duration::hours(24),
            Self::Days => now - Duration::days(30),
            Self::Months => now - Duration::days(365),
            // The beginning of the log, not "no filter": one instant is comparable and
            // printable, and the SQL then has a single shape.
            Self::Total => chrono::NaiveDate::from_ymd_opt(1970, 1, 1)
                .expect("a real date")
                .and_hms_opt(0, 0, 0)
                .expect("a real time"),
        }
    }
}

/// What one aggregation row carries.
#[derive(Debug, Clone, Copy, Default, PartialEq)]
pub struct UsageAggregate {
    /// Rows counted.
    pub requests: u64,
    /// Prompt tokens, as the provider reported them.
    pub input: u64,
    /// Cache-read tokens.
    pub cache_read: u64,
    /// Cache-write tokens.
    pub cache_write: u64,
    /// Completion tokens.
    pub output: u64,
    /// Cost in USD.
    pub cost: f64,
}

impl UsageAggregate {
    /// An empty aggregate.
    pub fn zero() -> Self {
        Self::default()
    }

    /// Fold another aggregate into this one. Used to build a total from buckets rather
    /// than asking the database for it twice.
    pub fn merge(&mut self, other: &Self) {
        self.requests = self.requests.saturating_add(other.requests);
        self.input = self.input.saturating_add(other.input);
        self.cache_read = self.cache_read.saturating_add(other.cache_read);
        self.cache_write = self.cache_write.saturating_add(other.cache_write);
        self.output = self.output.saturating_add(other.output);
        self.cost += other.cost;
    }
}

/// One point of a series.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct SeriesPoint {
    /// The bucket's start, from `date_trunc`; rendered as an ISO instant by the caller.
    pub bucket: NaiveDateTime,
    /// What happened in it.
    pub aggregate: UsageAggregate,
}

/// One model's usage in the range.
#[derive(Debug, Clone, PartialEq)]
pub struct ModelRow {
    /// The model id that ran, after alias resolution.
    pub model: String,
    /// models.dev display name, when the catalog knows the model.
    pub name: Option<String>,
    /// What it used.
    pub aggregate: UsageAggregate,
}

/// One user's usage in the range, for a caller allowed to see everyone's.
#[derive(Debug, Clone, PartialEq)]
pub struct UserRow {
    /// The user row id.
    pub id: String,
    /// Display name, falling back to the email.
    pub user: String,
    /// Email.
    pub email: String,
    /// Last request, when there was one.
    pub last_used: Option<NaiveDateTime>,
    /// What they used.
    pub aggregate: UsageAggregate,
}

/// Everything the analytics endpoint answers.
#[derive(Debug, Clone, PartialEq)]
pub struct Analytics {
    /// Which window was asked for.
    pub range: Range,
    /// The inclusive start, as an instant.
    pub since: NaiveDateTime,
    /// The headline totals.
    pub totals: Totals,
    /// The series; one point for `Total`.
    pub series: Vec<SeriesPoint>,
    /// Per-model breakdown, most expensive first.
    pub by_model: Vec<ModelRow>,
    /// Per-user breakdown, present only for a caller with `usage.viewAll`.
    pub by_user: Option<Vec<UserRow>>,
}

#[cfg(test)]
mod tests {
    use super::*;
    use chrono::NaiveDate;

    fn at() -> NaiveDateTime {
        NaiveDate::from_ymd_opt(2026, 3, 15)
            .expect("a real date")
            .and_hms_opt(12, 0, 0)
            .expect("a real time")
    }

    /// The window is explicit, and `total` is the beginning of the log rather than "no
    /// filter": one instant is comparable and printable.
    #[test]
    fn every_range_has_a_definite_start_and_bucket() {
        assert_eq!(Range::Hours.since(at()), at() - Duration::hours(24));
        assert_eq!(Range::Days.since(at()), at() - Duration::days(30));
        assert_eq!(Range::Months.since(at()), at() - Duration::days(365));
        assert_eq!(Range::Total.since(at()).to_string(), "1970-01-01 00:00:00");
        assert_eq!(Range::Hours.as_str(), "hours");
        assert_eq!(Range::Hours.unit().as_str(), "hour");
        assert_eq!(Range::Days.unit().as_str(), "day");
        assert_eq!(Range::Total.unit().as_str(), "month");
    }

    /// An unknown range is refused rather than defaulted: showing 24 hours to someone who
    /// asked for a year is worse than a 400.
    #[test]
    fn a_range_round_trips_and_an_unknown_one_is_refused() {
        for range in Range::ALL {
            assert_eq!(Range::parse(range.as_str()), Some(range));
        }
        assert_eq!(Range::parse("weeks"), None);
        assert_eq!(Range::parse(""), None);
    }

    /// Merging buckets reproduces the total exactly, which is what lets one query serve
    /// both the series and the headline.
    #[test]
    fn buckets_merge_into_the_same_total() {
        let a = UsageAggregate {
            requests: 2,
            input: 100,
            cache_read: 10,
            cache_write: 5,
            output: 50,
            cost: 0.5,
        };
        let b = UsageAggregate {
            requests: 3,
            input: 200,
            cache_read: 20,
            cache_write: 0,
            output: 70,
            cost: 1.25,
        };
        let mut total = UsageAggregate::zero();
        total.merge(&a);
        total.merge(&b);
        assert_eq!(total.requests, 5);
        assert_eq!(total.input, 300);
        assert_eq!(total.cache_read, 30);
        assert_eq!(total.output, 120);
        assert!((total.cost - 1.75).abs() < 1e-12);
        assert_eq!(UsageAggregate::zero().cost, 0.0);
    }
}
