//! `request_bodies`: the replayable projection of one request, 1:1 with a row in
//! `requests`.
//!
//! Separate from `RequestRow` because the two have different lifetimes of
//! interest: the usage row is tiny and read constantly, the body is large, text
//! heavy and read when someone clicks "replay". Storing it in its own table is what
//! lets the body be dropped without touching the accounting.
//!
//! The limits are part of the feature, not an afterthought: image and attachment
//! parts are stripped (they dominate the size and a replay cannot reproduce them),
//! the body is bounded — a larger one is stored **truncated and flagged**, and the
//! API refuses to replay it rather than sending half a prompt — and a `noLog` key
//! stores nothing at all. A **failed** request stores a body too: the rows someone
//! most wants to retry are exactly the ones that failed.

use chrono::NaiveDateTime;
use sqlx::FromRow;

use crate::types::JsonColumn;

/// One row of `request_bodies`.
#[derive(Debug, Clone, FromRow)]
pub struct RequestBodyRow {
    /// Row id.
    pub id: String,
    /// The request this body belongs to. Unique, and a cascade delete: the body
    /// has no meaning without the usage row.
    pub request_id: String,
    /// The normalised request, minus the abort signal and the gateway extensions.
    ///
    /// Kept as opaque JSON: the shape is `wp_types::ChatRequest` with transport
    /// state removed, and re-declaring it here would give the replay path two
    /// definitions to keep in step.
    pub body: JsonColumn<serde_json::Value>,
    /// Size in bytes, as stored.
    pub bytes: i32,
    /// True when the body exceeded the cap and was cut. **Not replayable.**
    pub truncated: bool,
    /// Parts dropped because they cannot be replayed faithfully (images today).
    pub stripped_parts: i32,
    /// Creation time, UTC.
    pub created_at: NaiveDateTime,
}

impl RequestBodyRow {
    /// Whether this body may be sent upstream again.
    ///
    /// Truncation is the only refusal: a replay that silently sends half a prompt
    /// produces a confident answer to a question the user did not ask.
    #[must_use]
    pub const fn is_replayable(&self) -> bool {
        !self.truncated
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn body(truncated: bool) -> RequestBodyRow {
        RequestBodyRow {
            id: "b1".into(),
            request_id: "q1".into(),
            body: JsonColumn::value_of(serde_json::json!({"model": "gpt-4o"})),
            bytes: 21,
            truncated,
            stripped_parts: 0,
            created_at: crate::test_support::epoch(),
        }
    }

    /// A truncated body must refuse replay: a 409 is honest, half a prompt is not.
    #[test]
    fn a_truncated_body_is_not_replayable() {
        assert!(body(false).is_replayable());
        assert!(!body(true).is_replayable());
    }
}
