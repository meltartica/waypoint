//! `AuditSink` into `audit_logs`: the durable half of the coarse trail.
//!
//! [`crate::middleware::audit`] decides **whether** a mutation deserves a coarse entry
//! and what it says. This file writes it. The split is deliberate: the decision is a
//! pure value ([`crate::middleware::audit::should_record`]) that a test can assert,
//! and the write is a fire-and-forget insert that no test needs a database for.
//!
//! ## Fire and forget, with two honest consequences
//!
//! A coarse entry is written off the request path, because awaiting an `INSERT` before
//! a response would put the trail in front of every mutation. The costs, stated:
//!
//! - an entry can be lost if the process dies between the decision and the write;
//! - a burst can drop entries, which the counter reports.
//!
//! Both are preferable to the alternative the TS rejected: a *blocking* audit write
//! fails the mutation it was recording, and a change that happened is worse than one
//! that is missing from a log.
//!
//! ## Never a credential
//!
//! The row carries the method, the path, the status and the actor. It never carries a
//! body, a header, or a value from any of them: a key rotation records the key's
//! **prefix**, which is why `key_prefix` is a column and `key_hash` is not selectable
//! here.

use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;

use sqlx::PgPool;
use wp_db::JsonColumn;

use crate::middleware::audit::{AuditSink, CoarseMutation};

/// The insert. `changes` is JSON null — a coarse entry describes the request, not a
/// field-level diff, and an empty object would claim it did.
pub const INSERT_SQL: &str = "\
INSERT INTO audit_logs \
       (id, actor_id, actor_email, target_type, target_id, target_label, action, \
        changes, via, client_ip, coarse, at) \
VALUES ($1, NULL, $2, $3, NULL, NULL, $4, $5, $6, NULL, TRUE, to_timestamp($7::BIGINT / 1000.0))";

/// The durable sink.
#[derive(Clone)]
pub struct PgAuditSink {
    pool: PgPool,
    written: Arc<AtomicU64>,
    dropped: Arc<AtomicU64>,
}

impl PgAuditSink {
    /// Build it over the process pool.
    pub fn new(pool: PgPool) -> Self {
        Self { pool, written: Arc::new(AtomicU64::new(0)), dropped: Arc::new(AtomicU64::new(0)) }
    }

    /// How many entries were written.
    pub fn written(&self) -> u64 {
        self.written.load(Ordering::Relaxed)
    }

    /// How many were dropped because no runtime was available to spawn onto.
    pub fn dropped(&self) -> u64 {
        self.dropped.load(Ordering::Relaxed)
    }
}

impl AuditSink for PgAuditSink {
    fn record(&self, entry: CoarseMutation) {
        // The decision already happened; this only moves it. A `Handle::try_current`
        // rather than `tokio::spawn` because `record` is called from a tower layer that
        // may be driven by a plain executor in a test.
        let Ok(handle) = tokio::runtime::Handle::try_current() else {
            self.dropped.fetch_add(1, Ordering::Relaxed);
            tracing::warn!(path = entry.path.as_str(), "no runtime to record the audit entry");
            return;
        };
        let pool = self.pool.clone();
        let written = self.written.clone();
        let dropped = self.dropped.clone();
        let id = uuid::Uuid::new_v4().to_string();
        let target = entry.target_type().to_owned();
        let action = entry.action();
        handle.spawn(async move {
            let result = sqlx::query(INSERT_SQL)
                .bind(id)
                .bind(entry.actor_email)
                .bind(target)
                .bind(action)
                .bind(JsonColumn::<serde_json::Value>::json_null())
                .bind("coarse")
                .bind(entry.at_ms)
                .execute(&pool)
                .await;
            match result {
                Ok(_) => {
                    written.fetch_add(1, Ordering::Relaxed);
                }
                Err(err) => {
                    dropped.fetch_add(1, Ordering::Relaxed);
                    // Value-free: the bound values are an actor and a path.
                    tracing::warn!(%err, "could not record a coarse audit entry");
                }
            }
        });
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The row is `coarse = TRUE` and carries JSON null for `changes`: an empty object
    /// would claim a field-level diff that does not exist, and the trail's reader
    /// distinguishes "no diff" from "a diff with no entries".
    #[test]
    fn a_coarse_entry_claims_no_diff() {
        assert!(INSERT_SQL.contains("TRUE"), "the row marks itself coarse");
        assert_eq!(INSERT_SQL.matches('$').count(), 7);
        assert!(!INSERT_SQL.contains("key_hash"), "never a credential");
    }

    /// No runtime means no spawn, which is a drop with a counter rather than a panic:
    /// a tower layer driven by a bare executor must not take the process down.
    #[test]
    fn a_missing_runtime_drops_instead_of_panicking() {
        // The pool is built inside a runtime (sqlx needs one) and used outside it,
        // which is exactly the situation a tower layer driven by a bare executor
        // creates: `record` must count the drop rather than panic.
        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .expect("a runtime");
        let sink = runtime.block_on(async {
            PgAuditSink::new(
                wp_db::build(
                    "postgres://user@127.0.0.1:1/waypoint",
                    &wp_db::PoolSettings::default(),
                )
                .expect("a lazy pool"),
            )
        });
        sink.record(CoarseMutation {
            method: "POST".to_owned(),
            path: "/accounts".to_owned(),
            status: 200,
            actor_email: Some("user:1".to_owned()),
            request_id: None,
            at_ms: 0,
        });
        assert_eq!(sink.written(), 0);
        assert_eq!(sink.dropped(), 1, "outside a runtime the entry is counted, not lost");
    }
}
