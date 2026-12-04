//! `system_settings`: one row per instance-wide key.
//!
//! A key-value table rather than a column per setting, because these are things a
//! deployment toggles and each new one should not need a schema change. Values are
//! JSON so a setting can grow a shape without a migration.
//!
//! Deliberately **not** `user_settings`: that table is keyed by user and holds one
//! person's preferences, while this holds decisions that apply to everyone routing
//! through the instance, which only an operator may change.
//!
//! ## What lives here and is *not* in the settings registry
//!
//! `legal.documents`, `legal.footer`, the instance spend cap, the routing blob and
//! `model.aliases`. They are instance-wide, but they are documents and structures
//! rather than scalars with bounds, so they are read and validated by their owning
//! service. Secrets are here too, by omission: an API key belongs in the environment,
//! not in a row the dashboard can read.
//!
//! `value` is **NOT NULL**, so a setting is removed by deleting the row — writing the
//! JSON literal `null` leaves a row that every reader must then special-case.

use chrono::NaiveDateTime;
use sqlx::FromRow;

use crate::types::JsonColumn;

/// The primary key of one instance setting. Not a `cuid`: the key **is** the id.
pub const KEY_PRIMARY: &str = "key";

/// One row of `system_settings`.
#[derive(Debug, Clone, FromRow)]
pub struct SystemSettingRow {
    /// The setting's name, e.g. `model.aliases`.
    pub key: String,
    /// The stored value. NOT NULL: `require` is the only safe accessor.
    pub value: JsonColumn<serde_json::Value>,
    /// Last write, UTC.
    pub updated_at: NaiveDateTime,
}

impl SystemSettingRow {
    /// The stored value, or an error when the row holds JSON `null` instead.
    ///
    /// A `NOT NULL` JSON column can still hold the JSON literal, and a setting
    /// reader that treated that as "no value" would confuse "explicitly cleared" with
    /// "never set" — the same distinction the budget column enforces, in a table
    /// where it decides whether a legal document exists.
    pub fn require_value(&self) -> crate::error::Result<&serde_json::Value> {
        self.value.require("system_settings.value")
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn setting(value: JsonColumn<serde_json::Value>) -> SystemSettingRow {
        SystemSettingRow {
            key: "legal.documents".into(),
            value,
            updated_at: crate::test_support::epoch(),
        }
    }

    /// A stored value is readable; a JSON-literal null row is a data error rather
    /// than a silently empty setting.
    #[test]
    fn a_null_json_value_is_not_an_empty_setting() {
        assert_eq!(
            setting(JsonColumn::value_of(serde_json::json!([])))
                .require_value()
                .unwrap(),
            &serde_json::json!([])
        );
        assert!(setting(JsonColumn::json_null()).require_value().is_err());
        assert!(setting(JsonColumn::absent()).require_value().is_err());
    }

    /// A **stored empty array is authoritative**: falling back to a template on empty
    /// resurrects documents the moment the last one is deleted, i.e. a deletion that
    /// undoes itself.
    #[test]
    fn a_stored_empty_array_is_a_real_value() {
        let row = setting(JsonColumn::value_of(serde_json::json!([])));
        assert_eq!(row.require_value().unwrap().as_array().map(Vec::len), Some(0));
    }
}
