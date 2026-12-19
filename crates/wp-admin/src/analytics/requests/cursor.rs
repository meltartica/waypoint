//! The opaque keyset cursor for the request log.
//!
//! A cursor is the `(timestamp, id)` boundary of one row plus which side to read, so the
//! next request starts where this row ended instead of skipping a counted number of rows.
//! The spelling is internal: clients only echo a token the route handed them.
//!
//! `timestamp` is stored as Unix microseconds, matching Postgres `TIMESTAMP` resolution
//! (the column is `TIMESTAMP(3)` but the cursor keeps the value whole, not rounded).

use chrono::{DateTime, NaiveDateTime};

/// Which neighbouring page a cursor asks for.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CursorDirection {
    /// Rows strictly older than the boundary, in the log's newest-first order.
    Older,
    /// Rows strictly newer than the boundary, in the log's newest-first order.
    Newer,
}

/// A keyset boundary in the request log.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Cursor {
    /// The row's `"timestamp"`.
    pub timestamp: NaiveDateTime,
    /// The row's `id`, the tiebreaker on equal timestamps.
    pub id: String,
    /// Which side of the boundary to read.
    pub direction: CursorDirection,
}

impl Cursor {
    /// The next (older) page after the row at `(timestamp, id)`.
    pub fn older(timestamp: NaiveDateTime, id: impl Into<String>) -> Self {
        Self {
            timestamp,
            id: id.into(),
            direction: CursorDirection::Older,
        }
    }

    /// The previous (newer) page before the row at `(timestamp, id)`.
    pub fn newer(timestamp: NaiveDateTime, id: impl Into<String>) -> Self {
        Self {
            timestamp,
            id: id.into(),
            direction: CursorDirection::Newer,
        }
    }

    /// Render the opaque token handed to a client.
    pub fn encode(&self) -> String {
        let direction = match self.direction {
            CursorDirection::Older => "o",
            CursorDirection::Newer => "n",
        };
        format!(
            "v1.{direction}.{}.{}",
            self.timestamp.and_utc().timestamp_micros(),
            self.id
        )
    }

    /// Parse a token, rejecting malformed input rather than guessing a boundary.
    pub fn parse(raw: &str) -> Option<Self> {
        let mut parts = raw.splitn(4, '.');
        if parts.next()? != "v1" {
            return None;
        }
        let direction = match parts.next()? {
            "o" => CursorDirection::Older,
            "n" => CursorDirection::Newer,
            _ => return None,
        };
        let micros: i64 = parts.next()?.parse().ok()?;
        let timestamp = DateTime::from_timestamp_micros(micros)?.naive_utc();
        let id = parts.next()?;
        if id.is_empty() {
            return None;
        }
        Some(Self {
            timestamp,
            id: id.to_owned(),
            direction,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use chrono::NaiveDate;

    fn at() -> NaiveDateTime {
        NaiveDate::from_ymd_opt(2026, 3, 15)
            .expect("a real date")
            .and_hms_micro_opt(12, 0, 0, 123_456)
            .expect("a real time")
    }

    #[test]
    fn a_cursor_round_trips_with_subsecond_precision_and_direction() {
        let older = Cursor::older(at(), "req-2");
        let token = older.encode();
        assert_eq!(Cursor::parse(&token), Some(older));
        let newer = Cursor::newer(at(), "req.2");
        assert_eq!(Cursor::parse(&newer.encode()), Some(newer));
    }

    #[test]
    fn malformed_cursors_are_refused_not_guessed() {
        for raw in [
            "",
            "v2.o.0.req",
            "v1.x.0.req",
            "v1.o.nope.req",
            "v1.o.0.",
            "v1.o",
            "v1.o.99999999999999999999.req",
        ] {
            assert_eq!(Cursor::parse(raw), None, "{raw:?}");
        }
    }
}
