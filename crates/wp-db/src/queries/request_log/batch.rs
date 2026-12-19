//! The batched form of [`super::record_request`]: one statement for many queued rows.
//!
//! The queue writes at high throughput, and one round trip per row backs up the bounded
//! queue. [`record_request_batch`] binds the same columns with the same truncation and
//! derived status codes as [`super::record_request`]; only the statement carries several
//! `VALUES` tuples. A batch fails as a whole or writes every row, so the caller can
//! retry a rejected statement one row at a time without duplicating a row that landed.

use std::fmt::Write as _;

use super::*;

/// The number of columns [`INSERT_SQL`] binds per row.
const COLUMNS_PER_ROW: usize = 24;

/// One `INSERT ... VALUES (...), (...)` statement for `rows` usage rows.
///
/// The column list comes from [`INSERT_SQL`], so a change there reaches the batch form
/// rather than drifting into two lists of columns.
pub fn batch_insert_sql(rows: usize) -> String {
    let rows = rows.max(1);
    let (columns, _) = INSERT_SQL
        .split_once(" VALUES ")
        .expect("INSERT_SQL has a VALUES clause");
    let mut sql = String::with_capacity(INSERT_SQL.len() + rows * 36);
    sql.push_str(columns.trim_end());
    sql.push_str(" VALUES ");
    for row in 0..rows {
        if row > 0 {
            sql.push_str(", ");
        }
        sql.push('(');
        for column in 0..COLUMNS_PER_ROW {
            if column > 0 {
                sql.push_str(", ");
            }
            let index = row * COLUMNS_PER_ROW + column + 1;
            write!(sql, "${index}").expect("writing to a String cannot fail");
        }
        sql.push(')');
    }
    sql.push_str(" RETURNING id");
    sql
}

/// Write several usage rows in one statement and return their ids in row order.
///
/// All rows share one transaction boundary by virtue of being one statement: either
/// every row lands or none does. An empty slice issues no query.
pub async fn record_request_batch(
    pool: &PgPool,
    entries: &[NewRequest<'_>],
) -> Result<Vec<String>> {
    if entries.is_empty() {
        return Ok(Vec::new());
    }
    let ids: Vec<String> = entries.iter().map(|_| new_id()).collect();
    let sql = batch_insert_sql(entries.len());
    let mut query = sqlx::query_scalar::<_, String>(&sql);
    for (id, entry) in ids.iter().zip(entries) {
        query = bind_request!(query, id, entry, status_code(entry));
    }
    let returned: Vec<String> = query.fetch_all(pool).await?;
    debug_assert_eq!(returned.len(), entries.len());
    Ok(returned)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_batch_statement_has_one_insert_and_every_placeholder() {
        let sql = batch_insert_sql(3);
        assert_eq!(sql.matches("INSERT INTO requests").count(), 1);
        assert_eq!(sql.matches('$').count(), 3 * COLUMNS_PER_ROW);
        assert!(sql.contains("$1, $2"));
        assert!(sql.contains(&format!("${}", 3 * COLUMNS_PER_ROW)));
        assert!(sql.ends_with("RETURNING id"));
        assert!(sql.contains("\"timestamp\""));
    }

    #[test]
    fn the_batch_keeps_the_single_row_column_list() {
        let single = INSERT_SQL.split_once(" VALUES ").expect("VALUES").0;
        let batch = batch_insert_sql(2);
        assert!(batch.starts_with(single.trim_end()));
        assert_eq!(batch.matches("), (").count(), 1);
    }
}
