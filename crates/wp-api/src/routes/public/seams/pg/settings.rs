//! `system_settings`: the two blobs that are deliberately **not** registry settings
//! (`legal.documents` from `AGENTS.md` §9 and `model.aliases`), which is why they need a read
//! here rather than a `Snapshot` lookup: the registry answers typed instance settings, and
//! these are operator-authored documents and a name map.
//!
//! ## The write is all-or-nothing
//!
//! One transaction for the whole patch. A half-written legal document list is a set of
//! documents whose footer markers no longer match, which the admin surface would then refuse
//! to save again.
//!
//! The person-shaped rows used to live here too; they moved to [`super::people`] when they
//! stopped being a stub, because decrypting five tables is not the same job as reading two
//! settings blobs.

use futures::future::BoxFuture;
use serde_json::Value;
use sqlx::PgPool;

use super::super::Settings;

/// `system_settings`: the two blobs that are not registry settings.
#[derive(Clone)]
pub struct PgSettings {
    pool: PgPool,
}

impl PgSettings {
    /// Build it over the process pool.
    pub fn new(pool: PgPool) -> Self {
        Self { pool }
    }
}

impl Settings for PgSettings {
    fn rows(&self) -> BoxFuture<'_, Option<std::collections::BTreeMap<String, Value>>> {
        Box::pin(async move {
            let rows = sqlx::query_as::<_, (String, String)>(
                "SELECT key, value::text FROM system_settings",
            )
            .fetch_all(&self.pool)
            .await
            .ok()?;
            let mut map = std::collections::BTreeMap::new();
            for (key, value) in rows {
                if let Ok(value) = serde_json::from_str::<Value>(&value) {
                    map.insert(key, value);
                }
            }
            Some(map)
        })
    }

    fn write(&self, pairs: Vec<(String, Value)>) -> BoxFuture<'_, bool> {
        Box::pin(async move {
            let Ok(mut tx) = self.pool.begin().await else {
                return false;
            };
            for (key, value) in pairs {
                let statement = sqlx::query(
                    "INSERT INTO system_settings (key, value, updated_at) VALUES ($1, $2::jsonb, now()) \
                     ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()",
                )
                .bind(key)
                .bind(value.to_string());
                if statement.execute(&mut *tx).await.is_err() {
                    return false;
                }
            }
            tx.commit().await.is_ok()
        })
    }
}
