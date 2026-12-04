//! `provider_configs`: one caller's per-provider overrides.
//!
//! The unique key is `(user_id, provider)`, so a write IS an upsert. The `CASE` arms are what
//! make an **omitted** field leave the stored value alone: a form that only edits headers must
//! not silently wipe the endpoint, which is a typo away from sending a provider's whole traffic
//! somewhere unintended.

use futures::future::BoxFuture;
use serde_json::Value;
use sqlx::PgPool;

use super::super::Configs;
use super::{affected, json_field, json_row, json_rows};

/// The `provider_configs` projection.
const CONFIG_JSON: &str = "\
jsonb_build_object('provider', provider, 'endpoint', endpoint, \
'customHeaders', custom_headers, 'active', active, 'createdAt', created_at)";

/// The production provider-config directory.
#[derive(Clone)]
pub struct PgConfigs {
    pool: PgPool,
}

impl PgConfigs {
    /// Build it over the process pool.
    pub fn new(pool: PgPool) -> Self {
        Self { pool }
    }
}

impl Configs for PgConfigs {
    fn list(&self, user_id: String) -> BoxFuture<'_, Vec<Value>> {
        Box::pin(async move {
            let sql = format!(
                "SELECT {CONFIG_JSON}::text FROM provider_configs WHERE user_id = $1 ORDER BY provider ASC"
            );
            json_rows(&self.pool, &sql, vec![user_id]).await.unwrap_or_default()
        })
    }

    fn find(&self, user_id: String, provider: String) -> BoxFuture<'_, Option<Value>> {
        Box::pin(async move {
            let sql = format!(
                "SELECT {CONFIG_JSON}::text FROM provider_configs WHERE user_id = $1 AND provider = $2"
            );
            json_row(&self.pool, &sql, vec![user_id, provider]).await
        })
    }

    fn upsert(
        &self,
        user_id: String,
        provider: String,
        fields: Value,
    ) -> BoxFuture<'_, Option<Value>> {
        Box::pin(async move {
            let sql = format!(
                "INSERT INTO provider_configs (user_id, provider, endpoint, custom_headers, active, \
                 created_at, updated_at) VALUES ($1, $2, $3, $4::jsonb, COALESCE($5::BOOLEAN, TRUE), \
                 now(), now()) \
                 ON CONFLICT (user_id, provider) DO UPDATE SET \
                   endpoint = CASE WHEN $6::BOOLEAN THEN EXCLUDED.endpoint ELSE provider_configs.endpoint END, \
                   custom_headers = CASE WHEN $7::BOOLEAN THEN EXCLUDED.custom_headers ELSE provider_configs.custom_headers END, \
                   active = COALESCE($5::BOOLEAN, provider_configs.active), \
                   updated_at = now() \
                 RETURNING {CONFIG_JSON}::text"
            );
            let value = sqlx::query_scalar::<_, String>(&sql)
                .bind(&user_id)
                .bind(&provider)
                .bind(fields.get("endpoint").and_then(Value::as_str))
                .bind(json_field(&fields, "customHeaders"))
                .bind(fields.get("active").and_then(Value::as_bool))
                .bind(fields.get("endpoint").is_some())
                .bind(fields.get("customHeaders").is_some())
                .fetch_optional(&self.pool)
                .await
                .ok()??;
            serde_json::from_str(&value).ok()
        })
    }

    fn delete(&self, user_id: String, provider: String) -> BoxFuture<'_, bool> {
        Box::pin(async move {
            affected(
                &self.pool,
                "DELETE FROM provider_configs WHERE user_id = $1 AND provider = $2",
                vec![user_id, provider],
            )
            .await
        })
    }
}
