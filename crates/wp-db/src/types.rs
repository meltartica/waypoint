//! Shared column newtypes: the JSON tri-state and the seconds-vs-instants bridge for
//! `Account.token_expires_at`.
//!
//! The first of these is the whole reason this module exists. Prisma distinguishes
//! **`DbNull`** (SQL `NULL`) from **`JsonNull`** (the JSON literal `null`) on a
//! `Json?` column, and neither is a plain Rust `None`. Mapping the column to
//! `Option<T>` collapses both into `None`, which is survivable for a nullable
//! display field and wrong for anything enforced: clearing a spend cap writes
//! `JsonNull` in one code path and `DbNull` in another, and the reader that cannot
//! tell them apart silently leaves the cap **in force** (AGENTS.md §11 trap 11).
//! So the three states are three variants, and `JsonColumn` is used for every JSON
//! column in the crate, nullable or not — one type means a nullable/not-null
//! decision cannot quietly change the decode semantics.

use crate::error::{Error, Result};
use serde::de::DeserializeOwned;
use serde::Serialize;
use sqlx::encode::IsNull;
use sqlx::error::BoxDynError;
use sqlx::postgres::{PgArgumentBuffer, PgTypeInfo, PgValueRef, Postgres};
use sqlx::types::Json;
use sqlx::{Decode, Encode, Type};

/// `UnixSeconds` is re-exported so callers never reach into `wp-types` for it and
/// accidentally grab a different expiry type.
pub use wp_types::UnixSeconds;

/// The `"all"`-or-list column value, re-exported so every column that uses it can be
/// imported from one place. Defined in [`crate::allow_list`].
pub use crate::allow_list::AllOrList;

/// The value of one JSON column, keeping SQL `NULL` and JSON `null` apart.
///
/// Read [`JsonColumn::Absent`] as "the column was never written" and
/// [`JsonColumn::Null`] as "the column was explicitly cleared to the JSON literal
/// `null`". Both answer `None` to [`JsonColumn::value`] — the difference is visible
/// only through [`JsonColumn::is_absent`] and [`JsonColumn::is_json_null`], which is
/// exactly the distinction a writer must inspect before deciding a cap is off.
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub enum JsonColumn<T> {
    /// SQL `NULL`. Prisma calls this `DbNull`.
    #[default]
    Absent,
    /// The JSON literal `null`. Prisma calls this `JsonNull`.
    Null,
    /// A real JSON value of the column's mapped type.
    Value(T),
}

impl<T> JsonColumn<T> {
    /// The column was never written.
    #[must_use]
    pub const fn absent() -> Self {
        Self::Absent
    }

    /// The column was explicitly set to the JSON literal `null`.
    #[must_use]
    pub const fn json_null() -> Self {
        Self::Null
    }

    /// A real value.
    #[must_use]
    pub const fn value_of(value: T) -> Self {
        Self::Value(value)
    }

    /// True when the column is SQL `NULL`.
    #[must_use]
    pub const fn is_absent(&self) -> bool {
        matches!(self, Self::Absent)
    }

    /// True when the column holds the JSON literal `null`.
    #[must_use]
    pub const fn is_json_null(&self) -> bool {
        matches!(self, Self::Null)
    }

    /// True when the column holds a real value.
    #[must_use]
    pub const fn has_value(&self) -> bool {
        matches!(self, Self::Value(_))
    }

    /// The value, for either kind of empty column.
    #[must_use]
    pub const fn value(&self) -> Option<&T> {
        match self {
            Self::Value(v) => Some(v),
            Self::Absent | Self::Null => None,
        }
    }

    /// Consume the column, yielding the value for either kind of empty column.
    ///
    /// Use this where the two empty states genuinely mean the same thing (a header
    /// map). Use [`JsonColumn::is_absent`] where they do not (a spend cap).
    #[must_use]
    pub fn into_value(self) -> Option<T> {
        match self {
            Self::Value(v) => Some(v),
            Self::Absent | Self::Null => None,
        }
    }

    /// The value of a column the schema declares `NOT NULL`.
    ///
    /// A `NOT NULL` JSON column can still legally hold the JSON literal `null`, so
    /// this returns an error rather than an `Option`: the schema promised a value
    /// and a caller unwrapping `None` here would be reading a data bug as a
    /// business case.
    pub fn require(&self, what: &'static str) -> Result<&T> {
        self.value().ok_or_else(|| Error::InvalidValue {
            what,
            value: if self.is_absent() { "SQL NULL".into() } else { "JSON null".into() },
        })
    }

    /// Consume and map the inner value, preserving the empty states.
    #[must_use]
    pub fn map<U>(self, f: impl FnOnce(T) -> U) -> JsonColumn<U> {
        match self {
            Self::Absent => JsonColumn::Absent,
            Self::Null => JsonColumn::Null,
            Self::Value(v) => JsonColumn::Value(f(v)),
        }
    }

    /// Wrap a decoded column, turning the JSON literal `null` into
    /// [`JsonColumn::Null`] rather than trying to build `T` from it.
    pub fn from_json(raw: Option<serde_json::Value>) -> Result<Self>
    where
        T: DeserializeOwned,
    {
        match raw {
            None => Ok(Self::Absent),
            Some(serde_json::Value::Null) => Ok(Self::Null),
            Some(other) => Ok(Self::Value(serde_json::from_value(other)?)),
        }
    }

    /// The wire form Postgres will store, keeping the two empty states apart.
    pub fn to_json(&self) -> Result<Option<serde_json::Value>>
    where
        T: Serialize,
    {
        match self {
            Self::Absent => Ok(None),
            Self::Null => Ok(Some(serde_json::Value::Null)),
            Self::Value(v) => Ok(Some(serde_json::to_value(v)?)),
        }
    }
}

impl<T> Type<Postgres> for JsonColumn<T> {
    fn type_info() -> PgTypeInfo {
        <Json<serde_json::Value> as Type<Postgres>>::type_info()
    }

    fn compatible(ty: &PgTypeInfo) -> bool {
        <Json<serde_json::Value> as Type<Postgres>>::compatible(ty)
    }
}

impl<'q, T: Serialize> Encode<'q, Postgres> for JsonColumn<T> {
    fn encode_by_ref(&self, buf: &mut PgArgumentBuffer) -> std::result::Result<IsNull, BoxDynError> {
        let raw: Option<Json<serde_json::Value>> = self.to_json()?.map(Json);
        <Option<Json<serde_json::Value>> as Encode<'q, Postgres>>::encode_by_ref(&raw, buf)
    }
}

impl<'r, T: DeserializeOwned> Decode<'r, Postgres> for JsonColumn<T> {
    fn decode(value: PgValueRef<'r>) -> std::result::Result<Self, BoxDynError> {
        let raw = <Option<Json<serde_json::Value>> as Decode<'r, Postgres>>::decode(value)?;
        Ok(Self::from_json(raw.map(|Json(v)| v))?)
    }
}

/// `Account.token_expires_at` is an **INTEGER** column holding Unix seconds.
///
/// `UnixSeconds` carries an `i64`, so widening on read is free and narrowing on
/// write is a decision: the column runs out in 2038 and a silent truncation would
/// turn a valid future expiry into a past one, which reads as "credential expired"
/// rather than "column overflow".
#[must_use]
pub const fn unix_seconds_from_column(value: i32) -> UnixSeconds {
    UnixSeconds(value as i64)
}

/// A `TIMESTAMP(3)` column as the ISO-8601 string the domain types carry.
///
/// Prisma's `DateTime` maps to `TIMESTAMP(3)` **without** a time zone, and stores
/// UTC in it by convention. The trailing `Z` below is therefore a claim about how
/// the column is written, not something the column can prove — which is exactly why
/// the conversion lives here, in one place, instead of being re-derived by every
/// reader that formats a date.
#[must_use]
pub fn iso_from_column(ts: chrono::NaiveDateTime) -> String {
    ts.and_utc()
        .to_rfc3339_opts(chrono::SecondsFormat::Millis, true)
}

/// The reverse of [`unix_seconds_from_column`], refusing to truncate.
pub fn unix_seconds_to_column(value: UnixSeconds) -> Result<i32> {
    i32::try_from(value.0).map_err(|_| Error::InvalidValue {
        what: "token_expires_at (Unix seconds in an INTEGER column, max 2^31-1)",
        value: value.0.to_string(),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Trap 11. All three states must survive a round trip through the column's
    /// wire form; the two empty ones must stay distinguishable, or a cleared cap
    /// reads as an absent one and stays in force.
    #[test]
    fn json_column_round_trips_all_three_states() {
        let absent: JsonColumn<serde_json::Value> = JsonColumn::from_json(None).unwrap();
        let null: JsonColumn<serde_json::Value> =
            JsonColumn::from_json(Some(serde_json::Value::Null)).unwrap();
        let value: JsonColumn<serde_json::Value> =
            JsonColumn::from_json(Some(serde_json::json!({"limitUsd": 5.0}))).unwrap();

        assert!(absent.is_absent() && !absent.is_json_null());
        assert!(null.is_json_null() && !null.is_absent());
        assert_eq!(value.value(), Some(&serde_json::json!({"limitUsd": 5.0})));

        assert_eq!(absent.to_json().unwrap(), None);
        assert_eq!(null.to_json().unwrap(), Some(serde_json::Value::Null));
        assert_eq!(
            value.to_json().unwrap(),
            Some(serde_json::json!({"limitUsd": 5.0}))
        );
    }

    /// A JSON `null` must not be written as SQL `NULL`: that is the write half of
    /// the same trap, and it is the half that cannot be seen from the read side.
    #[test]
    fn json_null_is_encoded_as_json_not_as_sql_null() {
        let null: JsonColumn<serde_json::Value> = JsonColumn::json_null();
        let value: JsonColumn<serde_json::Value> = JsonColumn::value_of(serde_json::json!(1));
        let absent: JsonColumn<serde_json::Value> = JsonColumn::absent();
        assert_eq!(null.to_json().unwrap(), Some(serde_json::Value::Null));
        assert_eq!(value.to_json().unwrap(), Some(serde_json::json!(1)));
        assert_eq!(absent.to_json().unwrap(), None);
        assert_ne!(JsonColumn::<u8>::absent(), JsonColumn::<u8>::json_null());
    }

    /// The column is an INTEGER, so a seconds value past 2038 must be refused
    /// rather than truncated into a past instant.
    #[test]
    fn unix_seconds_that_the_int_column_cannot_hold_are_refused() {
        assert_eq!(unix_seconds_from_column(1_800_000_000), UnixSeconds(1_800_000_000));
        assert_eq!(unix_seconds_to_column(UnixSeconds(1_800_000_000)).unwrap(), 1_800_000_000);
        let too_late = UnixSeconds(i64::from(i32::MAX) + 1);
        assert!(unix_seconds_to_column(too_late).is_err());
    }
}
