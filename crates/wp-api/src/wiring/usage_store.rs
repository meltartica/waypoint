//! Reads that turn `requests` rows into the figures the usage page shows.
//!
//! ## One table, four questions
//!
//! `requests` is the only source of usage, so the totals, the series, the per-model
//! breakdown and the per-user breakdown are four `GROUP BY`s over one table rather than
//! four stores. They live together because they must agree: a page that sums its buckets
//! to one number and prints a different number beside them is wrong in a way no single
//! query can reveal.
//!
//! ## The bucket unit is a literal, never a parameter
//!
//! `date_trunc` takes its unit as a keyword, and Postgres will not accept a bind parameter
//! in that position. The statement is therefore built with [`BucketUnit::as_str`], which
//! returns one of three fixed words — not with anything that came from a request. A
//! string-shaped unit from a query parameter would be this file's only injection site.
//!
//! ## Cache tokens are summed, never added to `tokens`
//!
//! Every aggregate here keeps `cache_read` and `cache_write` in their own columns. The
//! headline `tokens` figure is `input + output`, because OpenAI's `prompt_tokens` already
//! includes cached tokens while Anthropic's `input_tokens` excludes them: adding cache
//! reads to a mixed pool double-counts one family and inflates the total.
//!
//! ## A range is an instant, not a flag
//!
//! Every function takes `since` as a value. `Range::Total` passes 1970 rather than "no
//! filter", so the SQL keeps one shape and a `NULL` can never mean two things.

use chrono::NaiveDateTime;
use sqlx::PgPool;
use wp_admin::analytics::{BucketUnit, ModelRow, NameIndex, SeriesPoint, UsageAggregate, UserRow};
use wp_types::ProviderName;

/// How many rows a breakdown may return.
///
/// A breakdown is a table on a page, not an export. Capping it here rather than in the
/// route means the two breakdowns cannot drift to different limits.
const BREAKDOWN_LIMIT: i64 = 100;

const TOTALS_SQL: &str = "SELECT count(*)::int8, coalesce(sum(input_tokens), 0)::int8, \
     coalesce(sum(cache_read_tokens), 0)::int8, coalesce(sum(cache_write_tokens), 0)::int8, \
     coalesce(sum(output_tokens), 0)::int8, coalesce(sum(cost), 0)::float8, \
     count(*) FILTER (WHERE unpriced)::int8 \
     FROM requests WHERE \"timestamp\" >= $1 AND user_id = $2";

const MODEL_SQL: &str = "SELECT model, max(provider) AS provider, count(*)::int8, \
     coalesce(sum(input_tokens), 0)::int8, coalesce(sum(cache_read_tokens), 0)::int8, \
     coalesce(sum(cache_write_tokens), 0)::int8, coalesce(sum(output_tokens), 0)::int8, \
     coalesce(sum(cost), 0)::float8 \
     FROM requests WHERE \"timestamp\" >= $1 AND user_id = $2 GROUP BY model \
     ORDER BY coalesce(sum(cost), 0) DESC, model ASC LIMIT $3";

const USER_SQL: &str = "SELECT u.id AS id, u.name AS name, u.email AS email, \
     max(r.\"timestamp\") AS last_used, count(*)::int8, \
     coalesce(sum(r.input_tokens), 0)::int8, coalesce(sum(r.cache_read_tokens), 0)::int8, \
     coalesce(sum(r.cache_write_tokens), 0)::int8, coalesce(sum(r.output_tokens), 0)::int8, \
     coalesce(sum(r.cost), 0)::float8 \
     FROM requests r JOIN users u ON u.id = r.user_id WHERE r.\"timestamp\" >= $1 \
     GROUP BY u.id, u.name, u.email ORDER BY coalesce(sum(r.cost), 0) DESC, u.email ASC LIMIT $2";

/// Totals over the window for one person, plus how many of those rows had no price.
///
/// The unpriced count is a separate question from the aggregate: a `cost` of zero is a
/// real answer for a free model and a missing answer for an unpriced one, and only the
/// count tells them apart.
///
/// `user` is not optional. The dashboard answers "what did I spend", and the instance-wide
/// view is the per-user breakdown beside it — a scope that widened with a permission would
/// make the same card mean two things to two people reading the same page.
pub async fn totals(
    pool: &PgPool,
    since: NaiveDateTime,
    user: &str,
) -> Result<(UsageAggregate, u64), String> {
    let row = sqlx::query_as::<_, (i64, i64, i64, i64, i64, f64, i64)>(TOTALS_SQL)
        .bind(since)
        .bind(user)
        .fetch_one(pool)
        .await
        .map_err(|error| error.to_string())?;
    Ok((aggregate_of(row.0, row.1, row.2, row.3, row.4, row.5), row.6.max(0) as u64))
}

/// The series for one person, oldest bucket first.
pub async fn series(
    pool: &PgPool,
    since: NaiveDateTime,
    user: &str,
    unit: BucketUnit,
) -> Result<Vec<SeriesPoint>, String> {
    let sql = series_sql(unit);
    let rows = sqlx::query_as::<_, (NaiveDateTime, i64, i64, i64, i64, i64, f64)>(&sql)
        .bind(since)
        .bind(user)
        .fetch_all(pool)
        .await
        .map_err(|error| error.to_string())?;
    Ok(rows
        .into_iter()
        .map(|row| SeriesPoint {
            bucket: row.0,
            aggregate: aggregate_of(row.1, row.2, row.3, row.4, row.5, row.6),
        })
        .collect())
}

/// Per-model usage, most expensive first, with display names from the price snapshot.
///
/// A model runs on one provider in practice, so the group is the model id and the provider
/// is reported as the one that served it most recently. Grouping by the pair would split a
/// model across two rows on the day an account moved, which reads as a regression.
pub async fn by_model(
    pool: &PgPool,
    since: NaiveDateTime,
    user: &str,
    names: &NameIndex,
) -> Result<Vec<ModelRow>, String> {
    let rows = sqlx::query_as::<_, (String, String, i64, i64, i64, i64, i64, f64)>(MODEL_SQL)
        .bind(since)
        .bind(user)
        .bind(BREAKDOWN_LIMIT)
        .fetch_all(pool)
        .await
        .map_err(|error| error.to_string())?;
    Ok(rows
        .into_iter()
        .map(|row| {
            let provider = row.1.parse::<ProviderName>().ok();
            ModelRow {
                name: provider
                    .and_then(|provider| names.lookup(provider, &row.0))
                    .map(str::to_owned),
                model: row.0,
                aggregate: aggregate_of(row.2, row.3, row.4, row.5, row.6, row.7),
            }
        })
        .collect())
}

/// Per-user usage, most expensive first. Only reachable for a caller with `usage.viewAll`.
///
/// The join is inner: a `requests` row whose user was deleted belongs to nobody, and
/// inventing an "unknown" row would put a name on the page that no longer exists.
pub async fn by_user(pool: &PgPool, since: NaiveDateTime) -> Result<Vec<UserRow>, String> {
    let rows = sqlx::query_as::<
        _,
        (String, String, String, Option<NaiveDateTime>, i64, i64, i64, i64, i64, f64),
    >(USER_SQL)
    .bind(since)
    .bind(BREAKDOWN_LIMIT)
    .fetch_all(pool)
    .await
    .map_err(|error| error.to_string())?;
    Ok(rows
        .into_iter()
        .map(|row| UserRow {
            user: display_name(&row.1, &row.2),
            id: row.0,
            email: row.2,
            last_used: row.3,
            aggregate: aggregate_of(row.4, row.5, row.6, row.7, row.8, row.9),
        })
        .collect())
}

/// The series statement for one bucket unit.
///
/// Separate from [`series`] so a test can read the statement without a database: the only
/// thing that varies is a keyword Postgres will not accept as a bind parameter, and it
/// comes from a closed enum rather than from a request. This is the one place in the file
/// where a string is built into SQL, so it is the one place worth asserting about.
fn series_sql(unit: BucketUnit) -> String {
    format!(
        "SELECT date_trunc('{}', \"timestamp\") AS bucket, count(*)::int8, \
         coalesce(sum(input_tokens), 0)::int8, coalesce(sum(cache_read_tokens), 0)::int8, \
         coalesce(sum(cache_write_tokens), 0)::int8, coalesce(sum(output_tokens), 0)::int8, \
         coalesce(sum(cost), 0)::float8 \
         FROM requests WHERE \"timestamp\" >= $1 AND user_id = $2 GROUP BY 1 ORDER BY 1 ASC",
        unit.as_str()
    )
}

/// A person's label: their name when they set one, their email otherwise.
fn display_name(name: &str, email: &str) -> String {
    let trimmed = name.trim();
    if trimmed.is_empty() {
        email.to_owned()
    } else {
        trimmed.to_owned()
    }
}

/// Assemble an aggregate from the column order every statement above selects.
///
/// One constructor rather than six inline literals: the day a seventh column is summed,
/// the compiler points at one place instead of at whichever call site was written last.
fn aggregate_of(
    requests: i64,
    input: i64,
    cache_read: i64,
    cache_write: i64,
    output: i64,
    cost: f64,
) -> UsageAggregate {
    UsageAggregate {
        requests: requests.max(0) as u64,
        input: input.max(0) as u64,
        cache_read: cache_read.max(0) as u64,
        cache_write: cache_write.max(0) as u64,
        output: output.max(0) as u64,
        cost,
    }
}

#[cfg(test)]
mod tests;
