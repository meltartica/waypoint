//! What can be checked about the usage reads without a database.
//!
//! The statements themselves are only proved by Postgres — a green test here has never
//! told anyone whether a query runs. What it can prove is the two things that failed
//! before: that every statement quotes the camelCase `timestamp` column, and that the one
//! statement built by string interpolation cannot carry anything but a fixed keyword.

use super::*;

/// `requests."timestamp"` is camelCase with no `@map`, so an unquoted name is folded to
/// lower case and the statement fails at runtime with `column timestamp does not exist`.
/// The same trap already cost a `SELECT *` on `model_prices`; this is the cheap guard.
#[test]
fn every_statement_quotes_the_camel_case_column() {
    for sql in [TOTALS_SQL, MODEL_SQL, USER_SQL, &series_sql(BucketUnit::Day)] {
        assert!(sql.contains("\"timestamp\""), "{sql}");
        assert!(!sql.contains(" timestamp "), "{sql}");
    }
}

/// The bucket unit is the only interpolated value in the file, so it must be one of the
/// three words `date_trunc` knows. A fourth would mean the enum grew and this statement
/// was forgotten — which a `SELECT date_trunc('week', …)` would not report as an error.
#[test]
fn the_series_unit_is_one_of_the_three_words_date_trunc_knows() {
    for unit in [BucketUnit::Hour, BucketUnit::Day, BucketUnit::Month] {
        let sql = series_sql(unit);
        assert!(
            sql.contains(&format!("date_trunc('{}'", unit.as_str())),
            "{sql}"
        );
        let word = unit.as_str();
        assert!(["hour", "day", "month"].contains(&word), "{word}");
    }
}

/// A negative count is impossible in Postgres, but the cast to `u64` would wrap one into
/// eighteen quintillion. Clamping is cheaper than explaining that number on a dashboard.
#[test]
fn aggregate_counts_are_clamped_before_the_unsigned_cast() {
    let aggregate = aggregate_of(-1, -1, -1, -1, -1, 0.5);
    assert_eq!(aggregate.requests, 0);
    assert_eq!(aggregate.input, 0);
    assert_eq!(aggregate.cache_read, 0);
    assert_eq!(aggregate.cache_write, 0);
    assert_eq!(aggregate.output, 0);
    assert_eq!(aggregate.cost, 0.5);
}

/// The cost is carried through untouched: a zero is a real answer for a free model, and
/// rounding it away here would make an unpriced row indistinguishable from a free one.
#[test]
fn a_zero_cost_survives_the_aggregate() {
    let aggregate = aggregate_of(1, 10, 0, 0, 5, 0.0);
    assert_eq!(aggregate.cost, 0.0);
    assert!((aggregate.cost - 0.0).abs() < f64::EPSILON);
}

/// A user who never set a name is shown by email, and a whitespace-only name counts as
/// unset: the column is `text NOT NULL` but "" is what the form sends when it is cleared.
#[test]
fn a_blank_name_falls_back_to_the_email() {
    assert_eq!(display_name("Win", "hi@wincs.dev"), "Win");
    assert_eq!(display_name("", "hi@wincs.dev"), "hi@wincs.dev");
    assert_eq!(display_name("   ", "hi@wincs.dev"), "hi@wincs.dev");
}
