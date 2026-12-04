//! `SettingStore` over `system_settings`: buffered, then flushed all-or-nothing.
//!
//! Ported from `updateSettings` in `apps/api/src/services/instance-settings.ts`.
//!
//! ## Why this buffers
//!
//! [`SettingStore::upsert`] is **synchronous and takes `&mut self`** — deliberately,
//! because the caller it was designed for is [`wp_admin::settings::update`], which
//! validates a whole patch and then writes it. A trait that awaited would force that
//! validation loop to be async for no reason, and a trait that wrote per key could
//! not use one transaction.
//!
//! So `upsert` records and [`PgSettingStore::flush`] writes. That is not a
//! workaround: it is the shape that makes the all-or-nothing promise real. `update`
//! returns `Err` **before** any upsert is called when any value in the patch is
//! rejected, so a flush after a successful `update` writes exactly the accepted
//! values, in one transaction, and a failed flush leaves the stored rows untouched.
//!
//! ## The snapshot is refreshed by the caller
//!
//! A write does not mutate [`wp_admin::settings::Snapshot`]. The route that saves
//! settings calls `snapshot.load(...)` with the rows it just wrote, which is what
//! `AGENTS.md` §8 means by "refreshed at boot, on write, and every 5 min" — one
//! refresh point, not a writer that also mutates the reader.

use sqlx::PgPool;
use wp_admin::settings::{SettingStore, SettingValue};
use wp_db::JsonColumn;

/// The write. One statement per key, inside one transaction.
pub const UPSERT_SQL: &str = "\
INSERT INTO system_settings (key, value, updated_at) VALUES ($1, $2, now()) \
ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()";

/// Reads every stored row, for `Snapshot::load`.
pub const LOAD_SQL: &str = "SELECT key, value, updated_at FROM system_settings";

/// A buffered settings write.
pub struct PgSettingStore {
    pool: PgPool,
    pending: Vec<(String, SettingValue)>,
}

impl PgSettingStore {
    /// Build it over the process pool.
    pub fn new(pool: PgPool) -> Self {
        Self { pool, pending: Vec::new() }
    }

    /// The values waiting to be written.
    pub fn pending(&self) -> &[(String, SettingValue)] {
        &self.pending
    }

    /// Write everything buffered, in one transaction, and empty the buffer.
    ///
    /// Returns how many rows were written. A failure leaves the buffer intact, so a
    /// caller can retry or report without having lost the accepted patch.
    pub async fn flush(&mut self) -> Result<usize, wp_db::Error> {
        if self.pending.is_empty() {
            return Ok(0);
        }
        let mut tx = self.pool.begin().await?;
        for (key, value) in &self.pending {
            sqlx::query(UPSERT_SQL)
                .bind(key)
                .bind(JsonColumn::value_of(value.to_json()))
                .execute(&mut *tx)
                .await?;
        }
        tx.commit().await?;
        let written = self.pending.len();
        self.pending.clear();
        Ok(written)
    }

    /// Throw away everything buffered. For the rejected-patch path, where nothing may
    /// be written.
    pub fn discard(&mut self) {
        self.pending.clear();
    }
}

impl SettingStore for PgSettingStore {
    fn upsert(&mut self, key: &str, value: SettingValue) {
        // Replace rather than append when a patch names the same key twice: the last
        // value is the one the operator sees in the form, and two rows for one key
        // would make the outcome depend on statement order.
        match self.pending.iter_mut().find(|(existing, _)| existing == key) {
            Some(slot) => slot.1 = value,
            None => self.pending.push((key.to_owned(), value)),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn store() -> PgSettingStore {
        // A lazy pool: `wp_db::build` never connects, which is what keeps this test
        // offline. Nothing below awaits a statement.
        let pool = wp_db::build(
            "postgres://user@127.0.0.1:1/waypoint",
            &wp_db::PoolSettings::default(),
        )
        .expect("a parseable URL builds a lazy pool");
        PgSettingStore::new(pool)
    }

    /// The buffer is what makes the all-or-nothing promise expressible: nothing is
    /// written until the caller has validated the whole patch and asked for a flush.
    #[tokio::test]
    async fn a_patch_is_buffered_until_it_is_flushed() {
        let mut store = store();
        store.upsert("gateway.maxBodyMb", SettingValue::Number(64.0));
        store.upsert("auth.accessTokenTtl", SettingValue::Number(3_600_000.0));
        assert_eq!(store.pending().len(), 2);
        store.discard();
        assert!(store.pending().is_empty(), "a rejected patch writes nothing");
    }

    /// One key, one row. A patch that names a key twice keeps the last value rather
    /// than writing two rows whose order decides the outcome.
    #[tokio::test]
    async fn the_same_key_twice_keeps_the_last_value() {
        let mut store = store();
        store.upsert("gateway.maxBodyMb", SettingValue::Number(25.0));
        store.upsert("gateway.maxBodyMb", SettingValue::Number(40.0));
        let pending = store.pending();
        assert_eq!(pending.len(), 1);
        assert_eq!(pending[0].1, SettingValue::Number(40.0));
    }

    /// The upsert is a stored-row write, so the registry's precedence rule holds:
    /// the row wins over the declared default.
    #[test]
    fn the_write_is_an_upsert_on_the_primary_key() {
        assert!(UPSERT_SQL.contains("ON CONFLICT (key) DO UPDATE"));
        assert!(UPSERT_SQL.contains("updated_at = now()"));
        assert!(LOAD_SQL.contains("FROM system_settings"));
    }
}
