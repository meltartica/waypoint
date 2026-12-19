//! `RowSink`: the single writer of a `requests` row.
//!
//! Ported from `recordRequest` in `apps/api/src/services/request-log.ts`, whose comment
//! is the reason this is one function and not a call at each exit path: a request that
//! failed, was refused or was aborted must produce a row, and the success path must not
//! produce a second one. Two writers is how Cost and Usage double-counted a streamed
//! request in the TS (a route awaited a buffered `chat()` and then streamed, writing two
//! rows).
//!
//! ## The statement belongs to `wp-db`
//!
//! [`wp_db::queries::request_log::record_request`] owns the SQL and the quoted camelCase
//! column. This file delegates, which is why it has almost no code: a second `INSERT`
//! here would be a second definition of what a usage row is.
//!
//! ## Why the row is copied field by field
//!
//! `RowSink::insert` takes `NewRequest<'_>` and returns `BoxFuture<'_, …>`, where `'_`
//! elides to the **`&self`** lifetime. The borrow of `row` is therefore not carried into
//! the returned future, and a future that captured it would not type-check. Copying the
//! twenty borrowed strings into an owned mirror is the tax; the alternative is a row
//! type whose lifetime is tied to a stack frame the queue outlives — which is exactly
//! what `wp-admin`'s owned [`wp_admin::reqlog::RequestLogEntry`] exists to avoid on its
//! side.

use std::sync::Arc;

use chrono::NaiveDateTime;
use futures::future::BoxFuture;
use sqlx::PgPool;
use wp_admin::reqlog::{BatchOutcome, RowSink};
use wp_admin::Error;
use wp_db::models::request::RequestStatus;
use wp_db::queries::request_log::NewRequest;

/// The owned mirror of one usage row.
#[derive(Debug, Clone)]
struct OwnedRow {
    user_id: String,
    provider: String,
    model: String,
    input_tokens: u32,
    output_tokens: u32,
    cache_read_tokens: u32,
    cache_write_tokens: u32,
    cost: f64,
    unpriced: bool,
    latency_ms: u32,
    ttft_ms: Option<u32>,
    status: RequestStatus,
    status_code: Option<u16>,
    error: Option<String>,
    gateway_key_id: Option<String>,
    gateway_key_prefix: Option<String>,
    user_agent: Option<String>,
    client_ip: Option<String>,
    stream_requested: Option<bool>,
    outcome: Option<String>,
    upstream_attempts: Option<u32>,
    quarantined_skips: Option<u32>,
    timestamp: NaiveDateTime,
}

impl OwnedRow {
    fn take(row: NewRequest<'_>) -> Self {
        Self {
            user_id: row.user_id.to_owned(),
            provider: row.provider.to_owned(),
            model: row.model.to_owned(),
            input_tokens: row.input_tokens,
            output_tokens: row.output_tokens,
            cache_read_tokens: row.cache_read_tokens,
            cache_write_tokens: row.cache_write_tokens,
            cost: row.cost,
            unpriced: row.unpriced,
            latency_ms: row.latency_ms,
            ttft_ms: row.ttft_ms,
            status: row.status,
            status_code: row.status_code,
            error: row.error.map(str::to_owned),
            gateway_key_id: row.gateway_key_id.map(str::to_owned),
            gateway_key_prefix: row.gateway_key_prefix.map(str::to_owned),
            user_agent: row.user_agent.map(str::to_owned),
            client_ip: row.client_ip.map(str::to_owned),
            stream_requested: row.stream_requested,
            outcome: row.outcome.map(str::to_owned),
            upstream_attempts: row.upstream_attempts,
            quarantined_skips: row.quarantined_skips,
            timestamp: row.timestamp,
        }
    }

    fn borrow(&self) -> NewRequest<'_> {
        NewRequest {
            user_id: &self.user_id,
            provider: &self.provider,
            model: &self.model,
            input_tokens: self.input_tokens,
            output_tokens: self.output_tokens,
            cache_read_tokens: self.cache_read_tokens,
            cache_write_tokens: self.cache_write_tokens,
            cost: self.cost,
            unpriced: self.unpriced,
            latency_ms: self.latency_ms,
            ttft_ms: self.ttft_ms,
            status: self.status,
            status_code: self.status_code,
            error: self.error.as_deref(),
            gateway_key_id: self.gateway_key_id.as_deref(),
            gateway_key_prefix: self.gateway_key_prefix.as_deref(),
            user_agent: self.user_agent.as_deref(),
            client_ip: self.client_ip.as_deref(),
            stream_requested: self.stream_requested,
            outcome: self.outcome.as_deref(),
            upstream_attempts: self.upstream_attempts,
            quarantined_skips: self.quarantined_skips,
            timestamp: self.timestamp,
        }
    }
}

/// Where a usage row goes.
#[derive(Clone)]
pub struct PgRowSink {
    pool: PgPool,
}

impl PgRowSink {
    /// Build it over the process pool.
    pub fn new(pool: PgPool) -> Self {
        Self { pool }
    }
}

impl RowSink for PgRowSink {
    fn insert(&self, row: NewRequest<'_>) -> BoxFuture<'_, Result<String, Error>> {
        let owned = Arc::new(OwnedRow::take(row));
        let pool = self.pool.clone();
        Box::pin(async move {
            wp_db::queries::request_log::record_request(&pool, &owned.borrow())
                .await
                .map_err(|err| Error::Unavailable {
                    what: format!("the usage row was not written: {err}"),
                })
        })
    }

    /// One multi-row `INSERT` for the whole batch. A rejected statement wrote nothing,
    /// so the outer `Err` lets the queue retry the rows one at a time and isolate a bad
    /// row instead of dropping its neighbours.
    fn insert_batch<'a>(
        &'a self,
        rows: Vec<NewRequest<'a>>,
    ) -> BoxFuture<'a, BatchOutcome>
    where
        Self: Sync,
    {
        if rows.is_empty() {
            return Box::pin(async { Ok(Vec::new()) });
        }
        let owned: Vec<OwnedRow> = rows.into_iter().map(OwnedRow::take).collect();
        let pool = self.pool.clone();
        Box::pin(async move {
            let borrowed: Vec<NewRequest<'_>> = owned.iter().map(OwnedRow::borrow).collect();
            match wp_db::queries::request_log::record_request_batch(&pool, &borrowed).await {
                Ok(ids) => Ok(ids.into_iter().map(Ok).collect()),
                Err(err) => Err(Error::Unavailable {
                    what: format!("the usage row batch was not written: {err}"),
                }),
            }
        })
    }
}

#[cfg(test)]
mod tests {
    /// There is exactly one `INSERT` for a usage row, and it lives in `wp-db`. A second
    /// one here is how a streamed request ends up written twice and every cost figure
    /// doubles.
    #[test]
    fn the_statement_is_wp_dbs_and_not_a_second_copy() {
        let sql = wp_db::queries::request_log::INSERT_SQL;
        assert!(sql.contains("INSERT INTO requests"));
        assert!(sql.contains("\"timestamp\""), "the camelCase column must be quoted");
        assert!(sql.contains("RETURNING id"), "the row id must be the one written");
    }

    #[test]
    fn the_batch_statement_is_one_multi_row_insert() {
        let batch = wp_db::queries::request_log::batch_insert_sql(3);
        assert_eq!(batch.matches("INSERT INTO requests").count(), 1);
        assert_eq!(batch.matches('$').count(), 3 * 24);
        assert!(batch.contains("$1, $2"));
        assert!(batch.ends_with("RETURNING id"));
    }
}
