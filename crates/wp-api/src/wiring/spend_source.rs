//! `SpendSource` over `requests`.
//!
//! Ported from `spendSince` in `apps/api/src/services/budgets.ts`. Three scopes, one
//! statement each, and the **window** is the caller's: `period_window` in `wp-admin`
//! decides that a `month` means the calendar month, and this file must not second-guess
//! it.
//!
//! ## `requests."timestamp"` is quoted
//!
//! The only column the schema names in camelCase without `@map`, so an unquoted
//! identifier is lowercased by Postgres and the statement fails with
//! `column synced_at does not exist` (AGENTS.md §11 trap 8). The quoting is asserted by
//! a test because the compiler cannot see inside a SQL string.
//!
//! ## The figure is never higher than the truth
//!
//! `SUM(cost)` over rows that exist. The caller caches it for ten documented seconds and
//! the log queue may not have flushed the newest row yet, so both errors point the same
//! way: the cap can overshoot by that much traffic and never undershoots. That direction
//! is what makes the cache acceptable, and it is `wp-admin`'s decision — stated there,
//! honoured here.
//!
//! ## Attribution is a soft reference
//!
//! A key budget filters on `gateway_key_id`, which has **no foreign key** on purpose:
//! deleting a key must not rewrite history, and the spend it already incurred is part of
//! what the instance spent.

use chrono::NaiveDateTime;
use futures::future::BoxFuture;
use sqlx::PgPool;
use wp_admin::budgets::BudgetScope;
use wp_admin::budgets::check::SpendSource;
use wp_admin::Error;

/// The key scope. Quoted `"timestamp"` — see the module docs.
pub const KEY_SQL: &str = "\
SELECT COALESCE(SUM(cost), 0)::DOUBLE PRECISION FROM requests \
 WHERE gateway_key_id = $1 AND \"timestamp\" >= $2";

/// The user scope.
pub const USER_SQL: &str = "\
SELECT COALESCE(SUM(cost), 0)::DOUBLE PRECISION FROM requests \
 WHERE user_id = $1 AND \"timestamp\" >= $2";

/// The instance scope: every row in the window, whoever spent it.
pub const INSTANCE_SQL: &str =
    "SELECT COALESCE(SUM(cost), 0)::DOUBLE PRECISION FROM requests WHERE \"timestamp\" >= $1";

/// The production spend source.
#[derive(Clone)]
pub struct SpendReader {
    pool: PgPool,
}

impl SpendReader {
    /// Build it over the process pool.
    pub fn new(pool: PgPool) -> Self {
        Self { pool }
    }
}

impl SpendSource for SpendReader {
    fn spend(
        &self,
        scope: BudgetScope,
        id: Option<&str>,
        start: NaiveDateTime,
    ) -> BoxFuture<'_, Result<f64, Error>> {
        // The id is copied out of the borrow: `BoxFuture<'_>` elides to the `&self`
        // lifetime, so the returned future may not capture `id`.
        let id = id.map(str::to_owned);
        let pool = self.pool.clone();
        Box::pin(async move {
            let query = sqlx::query_scalar::<_, f64>(match scope {
                BudgetScope::Key => KEY_SQL,
                BudgetScope::User => USER_SQL,
                BudgetScope::Instance => INSTANCE_SQL,
            });
            let result = match scope {
                BudgetScope::Instance => query.bind(start).fetch_one(&pool).await,
                BudgetScope::Key | BudgetScope::User => {
                    // No id for a scoped sum is not "zero spent": it is a caller bug,
                    // and answering 0.0 would silently un-govern a cap.
                    let Some(id) = id else {
                        return Err(Error::Unavailable {
                            what: "a scoped spend sum was asked for with no id".to_owned(),
                        });
                    };
                    query.bind(id).bind(start).fetch_one(&pool).await
                }
            };
            result.map_err(|err| Error::Unavailable {
                what: format!("spend could not be summed: {err}"),
            })
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Trap 8, made checkable: the camelCase column is quoted in every statement. An
    /// unquoted one is lowercased by Postgres and the query fails at runtime with a
    /// message that names a column nobody wrote.
    #[test]
    fn the_camel_case_column_is_quoted_in_every_statement() {
        for sql in [KEY_SQL, USER_SQL, INSTANCE_SQL] {
            assert!(sql.contains("\"timestamp\""), "unquoted: {sql}");
            assert!(!sql.contains(" timestamp"), "an unquoted identifier: {sql}");
        }
    }

    /// One statement, one scope, and `COALESCE` so an empty window is `0.0` rather than
    /// a null that would have to be re-interpreted at every call site.
    #[test]
    fn every_scope_is_one_coalesced_statement() {
        for sql in [KEY_SQL, USER_SQL, INSTANCE_SQL] {
            assert_eq!(sql.matches("SELECT").count(), 1);
            assert!(sql.contains("COALESCE(SUM(cost), 0)"));
            assert!(sql.contains("FROM requests"));
        }
        assert_eq!(KEY_SQL.matches('$').count(), 2);
        assert_eq!(USER_SQL.matches('$').count(), 2);
        assert_eq!(INSTANCE_SQL.matches('$').count(), 1, "the instance scope has no id");
    }
}
