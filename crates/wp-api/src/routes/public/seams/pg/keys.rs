//! `gateway_keys`: the CRUD, the update merge, and rotation with one grace window.
//!
//! ## The update is one statement, not a read-then-write
//!
//! Two dashboard tabs editing the same key would overwrite each other's fields. The `CASE`
//! arms are what make an **absent** key in the patch mean "leave the column alone" rather than
//! "write null" — the difference `AGENTS.md` §11 trap 11 is about.
//!
//! ## Rotation carries exactly one previous generation, with an ABSOLUTE expiry
//!
//! Two overlapping windows make "which key is still valid" a question with several answers.
//! Clearing the window clears the **hash** as well as the expiry: an accepted credential with
//! no expiry never stops being accepted.

use futures::future::BoxFuture;
use serde_json::Value;
use sqlx::PgPool;

use super::super::Keys;
use super::{affected, json_field, json_row, json_rows, non_null, str_field};

/// The full `gateway_keys` projection, in the order the dashboard shows it.
pub const KEY_JSON: &str = "\
jsonb_build_object(\
'id', id, 'name', name, 'keyPrefix', key_prefix, 'active', active, \
'allowedModels', allowed_models, 'maxSessions', max_sessions, 'rateLimits', rate_limits, \
'schedule', schedule, 'noLog', no_log, 'autoResolve', auto_resolve, \
'configManage', config_manage, 'mcpDefault', mcp_default, \
'allowedConnections', allowed_connections, 'budget', budget, 'expiresAt', expires_at, \
'lastUsedAt', last_used_at, 'createdAt', created_at, 'updatedAt', updated_at, \
'previousKeyPrefix', previous_key_prefix, 'previousKeyExpiresAt', previous_key_expires_at)";

/// The production key directory.
#[derive(Clone)]
pub struct PgKeys {
    pool: PgPool,
}

impl PgKeys {
    /// Build it over the process pool.
    pub fn new(pool: PgPool) -> Self {
        Self { pool }
    }
}

impl Keys for PgKeys {
    fn list(&self, user_id: String) -> BoxFuture<'_, Vec<Value>> {
        Box::pin(async move {
            let sql = format!(
                "SELECT {KEY_JSON}::text FROM gateway_keys WHERE user_id = $1 ORDER BY created_at DESC"
            );
            json_rows(&self.pool, &sql, vec![user_id]).await.unwrap_or_default()
        })
    }

    fn find(&self, user_id: String, id: String) -> BoxFuture<'_, Option<Value>> {
        Box::pin(async move {
            let sql =
                format!("SELECT {KEY_JSON}::text FROM gateway_keys WHERE user_id = $1 AND id = $2");
            json_row(&self.pool, &sql, vec![user_id, id]).await
        })
    }

    fn create(&self, user_id: String, row: Value) -> BoxFuture<'_, Option<Value>> {
        Box::pin(async move {
            let id = uuid::Uuid::new_v4().to_string();
            let sql = format!(
                "INSERT INTO gateway_keys (id, user_id, name, key_prefix, key_hash, active, \
                 allowed_models, max_sessions, rate_limits, schedule, no_log, mcp_default, \
                 auto_resolve, config_manage, allowed_connections, budget, expires_at, \
                 created_at, updated_at) \
                 VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8, $9::jsonb, $10::jsonb, $11, \
                 $12, $13, $14, $15::jsonb, $16::jsonb, $17::timestamptz, now(), now()) \
                 RETURNING {KEY_JSON}::text"
            );
            let value = sqlx::query_scalar::<_, String>(&sql)
                .bind(&id)
                .bind(&user_id)
                .bind(str_field(&row, "name"))
                .bind(str_field(&row, "keyPrefix"))
                .bind(str_field(&row, "keyHash"))
                .bind(row.get("active").and_then(Value::as_bool).unwrap_or(true))
                .bind(json_field(&row, "allowedModels"))
                .bind(row.get("maxSessions").and_then(Value::as_i64).unwrap_or(0) as i32)
                .bind(json_field(&row, "rateLimits"))
                .bind(json_field(&row, "schedule"))
                .bind(row.get("noLog").and_then(Value::as_bool).unwrap_or(false))
                .bind(row.get("mcpDefault").and_then(Value::as_bool).unwrap_or(false))
                .bind(row.get("autoResolve").and_then(Value::as_bool).unwrap_or(false))
                .bind(row.get("configManage").and_then(Value::as_bool).unwrap_or(false))
                .bind(json_field(&row, "allowedConnections"))
                .bind(json_field(&row, "budget"))
                .bind(row.get("expiresAt").and_then(Value::as_str))
                .fetch_optional(&self.pool)
                .await
                .ok()??;
            serde_json::from_str(&value).ok()
        })
    }

    fn update(&self, user_id: String, id: String, patch: Value) -> BoxFuture<'_, Option<Value>> {
        Box::pin(async move {
            let sql = format!(
                "UPDATE gateway_keys SET \
                   name = COALESCE($3::TEXT, name), \
                   active = COALESCE($4::BOOLEAN, active), \
                   allowed_models = COALESCE($5::jsonb, allowed_models), \
                   max_sessions = COALESCE($6::INT, max_sessions), \
                   rate_limits = CASE WHEN $7::BOOLEAN THEN $8::jsonb ELSE rate_limits END, \
                   schedule = CASE WHEN $9::BOOLEAN THEN $10::jsonb ELSE schedule END, \
                   no_log = COALESCE($11::BOOLEAN, no_log), \
                   mcp_default = COALESCE($12::BOOLEAN, mcp_default), \
                   auto_resolve = COALESCE($13::BOOLEAN, auto_resolve), \
                   config_manage = COALESCE($14::BOOLEAN, config_manage), \
                   allowed_connections = COALESCE($15::jsonb, allowed_connections), \
                   budget = CASE WHEN $16::BOOLEAN THEN $17::jsonb ELSE budget END, \
                   expires_at = CASE WHEN $18::BOOLEAN THEN $19::timestamptz ELSE expires_at END, \
                   updated_at = now() \
                 WHERE user_id = $1 AND id = $2 \
                 RETURNING {KEY_JSON}::text"
            );
            let value = sqlx::query_scalar::<_, String>(&sql)
                .bind(&user_id)
                .bind(&id)
                .bind(patch.get("name").and_then(Value::as_str))
                .bind(patch.get("active").and_then(Value::as_bool))
                .bind(non_null(&patch, "allowedModels"))
                .bind(patch.get("maxSessions").and_then(Value::as_i64).map(|n| n as i32))
                .bind(patch.get("rateLimits").is_some())
                .bind(json_field(&patch, "rateLimits"))
                .bind(patch.get("schedule").is_some())
                .bind(json_field(&patch, "schedule"))
                .bind(patch.get("noLog").and_then(Value::as_bool))
                .bind(patch.get("mcpDefault").and_then(Value::as_bool))
                .bind(patch.get("autoResolve").and_then(Value::as_bool))
                .bind(patch.get("configManage").and_then(Value::as_bool))
                .bind(non_null(&patch, "allowedConnections"))
                .bind(patch.get("budget").is_some())
                .bind(json_field(&patch, "budget"))
                .bind(patch.get("expiresAt").is_some())
                .bind(patch.get("expiresAt").and_then(Value::as_str))
                .fetch_optional(&self.pool)
                .await
                .ok()??;
            serde_json::from_str(&value).ok()
        })
    }

    fn delete(&self, user_id: String, id: String) -> BoxFuture<'_, bool> {
        Box::pin(async move {
            affected(
                &self.pool,
                "DELETE FROM gateway_keys WHERE user_id = $1 AND id = $2",
                vec![user_id, id],
            )
            .await
        })
    }

    fn rotate(
        &self,
        user_id: String,
        id: String,
        next: Value,
        grace_ms: i64,
    ) -> BoxFuture<'_, Option<Value>> {
        Box::pin(async move {
            let sql = format!(
                "UPDATE gateway_keys SET \
                   previous_key_prefix = key_prefix, previous_key_hash = key_hash, \
                   previous_key_expires_at = CASE WHEN $4::BIGINT > 0 \
                     THEN now() + ($4::BIGINT * INTERVAL '1 millisecond') ELSE NULL END, \
                   key_prefix = $3, key_hash = $5, rotated_at = now(), updated_at = now() \
                 WHERE user_id = $1 AND id = $2 \
                 RETURNING {KEY_JSON}::text"
            );
            let value = sqlx::query_scalar::<_, String>(&sql)
                .bind(&user_id)
                .bind(&id)
                .bind(str_field(&next, "keyPrefix"))
                .bind(grace_ms)
                .bind(str_field(&next, "keyHash"))
                .fetch_optional(&self.pool)
                .await
                .ok()??;
            serde_json::from_str(&value).ok()
        })
    }

    fn grace(
        &self,
        user_id: String,
        id: String,
        expires_at: Option<String>,
    ) -> BoxFuture<'_, Option<Value>> {
        Box::pin(async move {
            let sql = format!(
                "UPDATE gateway_keys SET \
                   previous_key_expires_at = $3::timestamptz, \
                   previous_key_hash = CASE WHEN $3::timestamptz IS NULL THEN NULL ELSE previous_key_hash END, \
                   previous_key_prefix = CASE WHEN $3::timestamptz IS NULL THEN NULL ELSE previous_key_prefix END, \
                   updated_at = now() \
                 WHERE user_id = $1 AND id = $2 \
                 RETURNING {KEY_JSON}::text"
            );
            let value = sqlx::query_scalar::<_, String>(&sql)
                .bind(&user_id)
                .bind(&id)
                .bind(expires_at)
                .fetch_optional(&self.pool)
                .await
                .ok()??;
            serde_json::from_str(&value).ok()
        })
    }
}
