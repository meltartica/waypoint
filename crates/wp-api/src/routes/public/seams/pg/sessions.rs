//! `sessions`: listing, revoking and opening one row.
//!
//! Two statements carry a decision each:
//!
//! - [`PgSessions::revoke`] is `updateMany({id, userId, revokedAt: null})`'s shape. The id
//!   travels as a JWT claim, so a plain `update` would let anyone holding an id revoke
//!   somebody else's session (`AGENTS.md` §7).
//! - [`PgSessions::revoke_all_except`] excludes the caller's own row: "sign out everywhere"
//!   that also signs you out is a support ticket, not a feature.

use futures::future::BoxFuture;
use serde_json::Value;
use sqlx::PgPool;

use super::super::{SessionView, Sessions};
use super::{affected, text};

/// The production session directory.
#[derive(Clone)]
pub struct PgSessions {
    pool: PgPool,
}

impl PgSessions {
    /// Build it over the process pool.
    pub fn new(pool: PgPool) -> Self {
        Self { pool }
    }
}

impl Sessions for PgSessions {
    fn list(&self, user_id: String, limit: i64) -> BoxFuture<'_, Vec<SessionView>> {
        Box::pin(async move {
            let sql = "SELECT jsonb_build_object('id', id, 'user_agent', user_agent, 'ip', ip, \
                       'created_at', created_at, 'last_used_at', last_used_at, 'revoked_at', \
                       revoked_at)::text FROM sessions WHERE user_id = $1 \
                       ORDER BY created_at DESC LIMIT $2";
            let rows = sqlx::query_scalar::<_, String>(sql)
                .bind(user_id)
                .bind(limit)
                .fetch_all(&self.pool)
                .await
                .unwrap_or_default();
            rows.into_iter()
                .filter_map(|text| serde_json::from_str::<Value>(&text).ok())
                .map(|value| SessionView {
                    id: text(&value, "id"),
                    user_agent: value.get("user_agent").and_then(Value::as_str).map(str::to_owned),
                    ip: value.get("ip").and_then(Value::as_str).map(str::to_owned),
                    created_at: text(&value, "created_at"),
                    last_used_at: value
                        .get("last_used_at")
                        .and_then(Value::as_str)
                        .map(str::to_owned),
                    revoked_at: value.get("revoked_at").and_then(Value::as_str).map(str::to_owned),
                })
                .collect()
        })
    }

    fn revoke(&self, user_id: String, session_id: String) -> BoxFuture<'_, bool> {
        Box::pin(async move {
            affected(
                &self.pool,
                "UPDATE sessions SET revoked_at = now() \
                 WHERE id = $1 AND user_id = $2 AND revoked_at IS NULL",
                vec![session_id, user_id],
            )
            .await
        })
    }

    fn revoke_all_except(&self, user_id: String, keep: Option<String>) -> BoxFuture<'_, i64> {
        Box::pin(async move {
            sqlx::query(
                "UPDATE sessions SET revoked_at = now() WHERE user_id = $1 \
                 AND revoked_at IS NULL AND ($2::TEXT IS NULL OR id <> $2)",
            )
            .bind(user_id)
            .bind(keep)
            .execute(&self.pool)
            .await
            .map(|done| done.rows_affected() as i64)
            .unwrap_or(0)
        })
    }

    fn open(
        &self,
        user_id: String,
        user_agent: Option<String>,
        ip: Option<String>,
    ) -> BoxFuture<'_, Option<String>> {
        Box::pin(async move {
            let id = uuid::Uuid::new_v4().to_string();
            sqlx::query(
                "INSERT INTO sessions (id, user_id, user_agent, ip, created_at) \
                 VALUES ($1, $2, $3, $4, now())",
            )
            .bind(&id)
            .bind(user_id)
            .bind(user_agent)
            .bind(ip)
            .execute(&self.pool)
            .await
            .ok()
            .map(|_| id)
        })
    }
}
