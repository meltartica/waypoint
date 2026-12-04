//! The price snapshot's write path, and the two reads the dashboard asks for.
//!
//! `crates/wp-admin/src/pricing/` decides *what* a row is — the billing id, the
//! money, the `source` spelling, the parse of a models.dev payload. This module is
//! the only place that decides *where* it goes, for the same reason every other
//! `wiring::` module exists: SQL in one place, arithmetic in another, and a test
//! that can read the statement without standing up Postgres.
//!
//! ## Three columns are quoted, and they have to be
//!
//! `model_prices` keeps Prisma's field names, so `cacheRead`, `cacheWrite` and
//! `syncedAt` are camelCase. Postgres folds an unquoted identifier to lowercase, so
//! `cacheRead` becomes `cacheread` and the answer is `column cacheread does not
//! exist` — a message naming a column nobody wrote (`AGENTS.md` §11 trap 8).
//! [`wp_db::models::price::SYNCED_AT`] exists so the `syncedAt` spelling has one
//! definition; the other two are written out here because they appear exactly once,
//! in this statement.
//!
//! ## One transaction for the whole snapshot
//!
//! The TypeScript upserted in chunks of 200, which is the right trade when the
//! statement is built dynamically and the payload is huge. Here the whole snapshot
//! is a few hundred rows against a prepared statement, so it goes in **one**
//! transaction: a reader then sees either the previous snapshot or the new one, and
//! never a half-applied catalogue where some models are named and their neighbours
//! are not. A snapshot split across two transactions is the state a request would
//! price against while the second half is still arriving.
//!
//! ## `ON CONFLICT` keeps the existing `id`
//!
//! `model_prices.id` has no database default, so an insert must supply one. The
//! update branch deliberately does **not** touch `id`: a snapshot refresh must not
//! rewrite the identity of a row that `requests.model_prices_id`-style references
//! (none exist today) or an operator's bookmark could point at. Identity is minted
//! once, on the insert.

use chrono::NaiveDateTime;
use serde_json::Value;
use sqlx::PgPool;

use wp_admin::pricing::{PriceRow, PriceSource};

/// Every stored price row, for a reader that needs the whole snapshot at once.
///
/// The catalogue is the reader: a model is advertised only when a price row names it
/// (`wp_admin::catalog::build`), so a `/models` page that passed `&[]` as the snapshot
/// answered an empty table on a database holding hundreds of priced models.
pub const ALL_SQL: &str = "SELECT * FROM model_prices ORDER BY provider ASC, model ASC";

/// Insert-or-update one price row, keyed on `(provider, model)`.
///
/// `EXCLUDED` throughout: a refresh replaces every column the catalogue owns. The
/// only column it does not replace is `id`, which is why that column is absent from
/// the `DO UPDATE` list.
pub const UPSERT_SQL: &str = r#"INSERT INTO model_prices
       (id, provider, model, name, input, output, "cacheRead", "cacheWrite", config, source, "syncedAt")
   VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
ON CONFLICT (provider, model) DO UPDATE SET
       name = EXCLUDED.name,
       input = EXCLUDED.input,
       output = EXCLUDED.output,
       "cacheRead" = EXCLUDED."cacheRead",
       "cacheWrite" = EXCLUDED."cacheWrite",
       config = EXCLUDED.config,
       source = EXCLUDED.source,
       "syncedAt" = EXCLUDED."syncedAt""#;

/// The newest `syncedAt` in the table, or `NULL` when the snapshot is empty.
///
/// `MAX` rather than `ORDER BY … LIMIT 1` because the write is atomic: every row of
/// a snapshot carries the same instant, so the maximum is that instant and not a
/// stray row from a previous partial write.
pub const LAST_SYNCED_SQL: &str = r#"SELECT MAX("syncedAt") FROM model_prices"#;

/// Total number of priced rows.
pub const TOTAL_SQL: &str = "SELECT COUNT(*) FROM model_prices";

/// Rows per billing provider, so an operator can see which providers the snapshot
/// covers at all.
pub const BY_PROVIDER_SQL: &str =
    "SELECT provider, COUNT(*) AS models FROM model_prices GROUP BY provider ORDER BY provider";

/// How many rows one provider's slice of the snapshot holds.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ProviderCount {
    /// The billing provider id (`openai`, `anthropic`, …), not the adapter id.
    pub provider: String,
    /// Rows filed under it.
    pub models: i64,
}

/// Write a parsed snapshot, stamping `synced_at` on every row.
///
/// Returns how many rows were written. An empty slice writes nothing and answers
/// `Ok(0)` **without opening a transaction**: a refresh that parsed zero rows is a
/// catalogue that has gone wrong upstream, and committing an empty transaction
/// would still be a write the log has to explain.
pub async fn write(
    pool: &PgPool,
    rows: &[PriceRow],
    synced_at: NaiveDateTime,
) -> Result<usize, String> {
    if rows.is_empty() {
        return Ok(0);
    }
    let mut tx = pool.begin().await.map_err(|err| err.to_string())?;
    for row in rows {
        sqlx::query(UPSERT_SQL)
            .bind(uuid::Uuid::new_v4().to_string())
            .bind(&row.billing)
            .bind(&row.model)
            .bind(row.name.as_deref())
            .bind(row.input)
            .bind(row.output)
            .bind(row.cache_read)
            .bind(row.cache_write)
            .bind(&row.config)
            .bind(source_of(row.source))
            .bind(synced_at)
            .execute(&mut *tx)
            .await
            .map_err(|err| err.to_string())?;
    }
    tx.commit().await.map_err(|err| err.to_string())?;
    Ok(rows.len())
}

/// The stored spelling of a source.
///
/// A pass-through to [`PriceSource::as_str`], which exists so the three spellings
/// are written once. Kept as a named function because the bind site reads better
/// than `.bind(row.source.as_str())` next to seven other binds.
fn source_of(source: PriceSource) -> &'static str {
    source.as_str()
}

/// Every stored price row, for a reader that needs the whole snapshot (the catalogue).
pub async fn load(pool: &PgPool) -> Result<Vec<PriceRow>, String> {
    let rows: Vec<wp_db::models::price::ModelPriceRow> = sqlx::query_as(ALL_SQL)
        .fetch_all(pool)
        .await
        .map_err(|err| err.to_string())?;
    Ok(rows.iter().map(PriceRow::from_stored).collect())
}

/// The newest snapshot instant, or `None` when no row exists.
pub async fn last_synced(pool: &PgPool) -> Result<Option<NaiveDateTime>, String> {
    let row: Option<Option<NaiveDateTime>> = sqlx::query_scalar(LAST_SYNCED_SQL)
        .fetch_one(pool)
        .await
        .map_err(|err| err.to_string())?;
    Ok(row.flatten())
}

/// The snapshot's size, in rows.
pub async fn total(pool: &PgPool) -> Result<i64, String> {
    sqlx::query_scalar::<_, i64>(TOTAL_SQL)
        .fetch_one(pool)
        .await
        .map_err(|err| err.to_string())
}

/// The snapshot's rows per billing provider.
pub async fn by_provider(pool: &PgPool) -> Result<Vec<ProviderCount>, String> {
    let rows: Vec<(String, i64)> = sqlx::query_as(BY_PROVIDER_SQL)
        .fetch_all(pool)
        .await
        .map_err(|err| err.to_string())?;
    Ok(rows
        .into_iter()
        .map(|(provider, models)| ProviderCount { provider, models })
        .collect())
}

/// How many top-level providers a models.dev payload carries.
///
/// The report's `fetchedProviders`, which the parse does not produce because
/// [`wp_admin::pricing::parse_catalog`] only walks the providers Waypoint maps.
/// `0` for a payload that is not an object, which is the same answer a catalogue of
/// zero providers gives.
pub fn payload_providers(payload: &Value) -> usize {
    payload.as_object().map_or(0, |providers| providers.len())
}

#[cfg(test)]
mod tests {
    use super::*;
    use wp_db::models::price::SYNCED_AT;

    /// The three camelCase columns must appear **quoted**, and the `syncedAt` spelling
    /// must be the one `wp-db` publishes.
    ///
    /// The statements are `const &str`, so the identifier cannot be interpolated at
    /// compile time; this test is what ties the literal to the constant. Without it the
    /// quote could be lost in an edit and the failure would arrive as
    /// `column syncedat does not exist` at three in the morning.
    #[test]
    fn every_camel_case_column_is_quoted() {
        for column in ["\"cacheRead\"", "\"cacheWrite\"", SYNCED_AT] {
            assert!(
                UPSERT_SQL.contains(column),
                "the upsert must name {column} with its quotes"
            );
        }
        assert!(LAST_SYNCED_SQL.contains(SYNCED_AT));
        assert_eq!(SYNCED_AT, "\"syncedAt\"");
    }

    /// A refresh replaces what the catalogue owns and nothing else: `id` is minted once,
    /// on the insert, so the update branch must not mention it.
    #[test]
    fn the_update_branch_leaves_the_row_identity_alone() {
        let update = UPSERT_SQL
            .split("DO UPDATE SET")
            .nth(1)
            .expect("an upsert has an update branch");
        assert!(!update.contains("id ="), "the identity must survive a refresh");
        for column in ["name = ", "config = ", "source = ", SYNCED_AT] {
            assert!(update.contains(column), "a refresh must replace {column}");
        }
    }

    /// A payload that is not an object carries no providers, and the report says `0`
    /// rather than failing: the parse is what refuses a malformed catalogue.
    #[test]
    fn a_payload_that_is_not_an_object_has_no_providers() {
        assert_eq!(payload_providers(&Value::Null), 0);
        assert_eq!(payload_providers(&serde_json::json!([1, 2])), 0);
        assert_eq!(
            payload_providers(&serde_json::json!({"openai": {}, "anthropic": {}})),
            2
        );
    }
}
