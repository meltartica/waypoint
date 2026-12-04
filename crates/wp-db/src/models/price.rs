//! `model_prices`: the models.dev snapshot, in USD per **million** tokens.
//!
//! **Three** columns are camelCase with no `@map` (AGENTS.md §11 trap 8): `"syncedAt"`,
//! `"cacheRead"` and `"cacheWrite"`. None is lowercase, so an unquoted reference is silently
//! folded to `syncedat` / `cacheread` / `cachewrite` and Postgres answers `column … does not
//! exist` — a message that names a column nobody wrote. Raw SQL must quote them, and
//! [`SYNCED_AT`] exists so the quoted spelling of the first has exactly one definition.
//!
//! The two cache columns also need a [`sqlx::FromRow`] rename, which is a different
//! mechanism with the same cause: without it a `SELECT *` fails at runtime with
//! `no column found for name: cache_read`. It failed exactly that way the first time
//! anything selected the whole row — every earlier statement named its columns.

use chrono::NaiveDateTime;
use sqlx::FromRow;

use crate::types::JsonColumn;

/// The quoted column identifier for `syncedAt`.
///
/// Every raw-SQL reference to the column goes through this constant. Writing
/// `synced_at` is the failure this constant exists to prevent: Postgres lowercases
/// an unquoted identifier, so the column it looks for is `syncedat` (and the error
/// message says `synced_at`), while the column that exists is `syncedAt`.
pub const SYNCED_AT: &str = "\"syncedAt\"";

/// One row of `model_prices`.
///
/// `(provider, model)` is unique: **a model id is not unique across providers**
/// (AGENTS.md §11 trap 4), and the price of `gpt-4o` through two providers is two
/// rows. A free model still needs a row — `input`/`output` of `0` is a real price,
/// not a missing one, and skipping it makes the model unnameable and therefore not
/// routable.
#[derive(Debug, Clone, FromRow)]
pub struct ModelPriceRow {
    /// Row id.
    pub id: String,
    /// Billing provider. Many-to-one with the adapter id (`codex` bills as
    /// `openai`), so this is the *billing* key, not an adapter key.
    pub provider: String,
    /// Model id.
    pub model: String,
    /// Display name from the catalogue, when it had one.
    pub name: Option<String>,
    /// USD per million input tokens.
    pub input: f64,
    /// USD per million output tokens.
    pub output: f64,
    /// USD per million cache-read tokens. **Column is `"cacheRead"`.**
    #[sqlx(rename = "cacheRead")]
    pub cache_read: f64,
    /// USD per million cache-write tokens. **Column is `"cacheWrite"`.**
    #[sqlx(rename = "cacheWrite")]
    pub cache_write: f64,
    /// The whole models.dev object, so no catalogue field is lost to the
    /// flattened columns.
    pub config: JsonColumn<serde_json::Value>,
    /// Where the row came from: `models.dev`, `provider`, or
    /// `models.dev:alias`. A prune must skip the last two.
    pub source: String,
    /// When the snapshot was refreshed. **Column is `"syncedAt"`.**
    #[sqlx(rename = "syncedAt")]
    pub synced_at: NaiveDateTime,
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Trap 8, in its cheapest observable form: the identifier the crate uses is
    /// quoted, so it can never be downcased into a column that does not exist.
    #[test]
    fn the_synced_at_identifier_is_quoted() {
        assert_eq!(SYNCED_AT, "\"syncedAt\"");
        assert!(SYNCED_AT.starts_with('"') && SYNCED_AT.ends_with('"'));
        assert_ne!(
            SYNCED_AT.to_ascii_lowercase(),
            SYNCED_AT,
            "an unquoted identifier would be folded to syncedat"
        );
    }

    /// A free model is priced, not missing: zero is a value, and an `Option`-style
    /// absence would make it unnameable.
    #[test]
    fn a_zero_price_is_a_price() {
        let free = ModelPriceRow {
            id: "p1".into(),
            provider: "openai".into(),
            model: "free-mini".into(),
            name: Some("Free Mini".into()),
            input: 0.0,
            output: 0.0,
            cache_read: 0.0,
            cache_write: 0.0,
            config: JsonColumn::absent(),
            source: "models.dev".into(),
            synced_at: crate::test_support::epoch(),
        };
        assert_eq!(free.input, 0.0);
        assert!(!free.model.is_empty());
    }
}
