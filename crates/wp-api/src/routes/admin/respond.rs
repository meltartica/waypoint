//! Reply shaping, so forty handlers do not each invent an envelope.
//!
//! The dashboard's success shape is `{success:true, data:…}` and its failure shape is
//! produced by [`ApiError`] — one definition each, which is the same rule
//! `AGENTS.md` §11 trap 2 states for the five protocol envelopes. A handler here returns
//! [`Reply`], so `?` works on a database error (`From<wp_db::Error> for ApiError` maps it
//! to 503 `DATABASE_UNAVAILABLE`) without any handler wording a status itself.

use axum::response::{IntoResponse, Response};
use axum::Json;
use serde_json::{json, Map, Value};

use crate::error::ApiError;

/// What a dashboard handler returns.
pub(crate) type Reply = Result<Response, ApiError>;

/// `{success:true, data:…}`.
pub(crate) fn ok(data: Value) -> Response {
    Json(json!({ "success": true, "data": data })).into_response()
}

/// `{success:true, data:[…]}`, with `rows` already shaped.
pub(crate) fn ok_list(rows: Vec<Value>) -> Response {
    ok(Value::Array(rows))
}

/// Flat JSON, with **no** envelope: the caller's own object is the whole body.
///
/// Only for the handful of routes whose TypeScript counterpart answered a flat object in which
/// `success` is a *result field* rather than the envelope's own. Wrapping them made two things
/// unreachable: `success:false` (the envelope's `true` shadowed it, so the Codex sign-in dialog
/// reported "Connected. The account is ready." on its first poll, before anything had happened)
/// and `data.data` (`{data:{data:[…]}}` arrived as an object, so the provider page's
/// `models.map` threw and the whole route unmounted).
pub(crate) fn raw(body: Value) -> Response {
    Json(body).into_response()
}

/// `{success:true}`, for a delete that has nothing to report.
pub(crate) fn plain() -> Response {
    Json(json!({ "success": true })).into_response()
}

/// `{success:true, data:…}` with 201, for a create.
pub(crate) fn created(data: Value) -> Response {
    (axum::http::StatusCode::CREATED, Json(json!({ "success": true, "data": data }))).into_response()
}

/// `{success:true, data:…, <extra>}`, for the two lists that carry stats beside the rows
/// (`/webhooks`, `/audit`). Kept as one function so the envelope's first two keys are
/// never reordered by a caller.
pub(crate) fn ok_with(data: Value, extra: Value) -> Response {
    let mut body = Map::new();
    body.insert("success".to_owned(), Value::Bool(true));
    body.insert("data".to_owned(), data);
    if let Value::Object(extra) = extra {
        for (key, value) in extra {
            // `success` and `data` are the envelope's; a caller may not overwrite them.
            if key != "success" && key != "data" {
                body.insert(key, value);
            }
        }
    }
    Json(Value::Object(body)).into_response()
}

/// 400 with the code the TypeScript route used (`VALIDATION_ERROR`, `INVALID_BUDGET`, …).
pub(crate) fn invalid(code: &'static str, message: impl Into<String>) -> ApiError {
    ApiError::bad_request(code, message)
}

/// 404. Not-mine and not-there answer the same on purpose: a 403 confirms existence.
pub(crate) fn not_found(what: &str) -> ApiError {
    ApiError::not_found(format!("{what} not found."))
}

/// 409 with a guard's own code (`SELF_DELETE`, `LAST_ADMIN`, …).
pub(crate) fn conflict(code: &'static str, message: impl Into<String>) -> ApiError {
    ApiError::new(409, code, message)
}

/// An ISO-8601 instant, to the millisecond, in UTC.
///
/// **Two timestamps on one account must not be rendered the same way**
/// (`AGENTS.md` §11 trap 22): `tokenExpiresAt` is Unix **seconds** and stays a number,
/// while `sessionExpiresAt` is a timestamp column and is this string. Rendering both as
/// a string put one of them fifty years out.
pub(crate) fn iso(ts: chrono::NaiveDateTime) -> String {
    ts.and_utc()
        .to_rfc3339_opts(chrono::SecondsFormat::Millis, true)
}

/// The same, when the column may be null.
pub(crate) fn iso_opt(ts: Option<chrono::NaiveDateTime>) -> Value {
    ts.map_or(Value::Null, |ts| Value::String(iso(ts)))
}

/// The first `take` characters of a secret, for a display prefix.
///
/// A **prefix only**: an audit entry and an account row name a key, never quote one
/// (`AGENTS.md` §9). Eight characters is enough to tell two keys apart in a list and
/// useless as a credential.
pub(crate) fn prefix_of(secret: &str, take: usize) -> String {
    let head: String = secret.chars().take(take).collect();
    format!("{head}…")
}

/// 400 for a body that is not a JSON object, naming the shape that was wanted.
pub(crate) fn require_object<'a>(body: &'a Value, what: &str) -> Result<&'a Map<String, Value>, ApiError> {
    body.as_object()
        .ok_or_else(|| invalid("VALIDATION_ERROR", format!("Send a JSON object with the {what}.")))
}

/// A string field, trimmed and non-empty, or `None`.
pub(crate) fn text(body: &Value, name: &str) -> Option<String> {
    body.get(name)
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(str::to_owned)
}

/// A boolean field, or `None` when absent. Absent and `false` are different decisions.
pub(crate) fn flag(body: &Value, name: &str) -> Option<bool> {
    body.get(name).and_then(Value::as_bool)
}

/// A finite, positive number, or `None`. A rejected parse is a refusal, never a zero.
#[allow(dead_code)] // a documented helper for a body field no route reads yet
pub(crate) fn positive(body: &Value, name: &str) -> Option<f64> {
    let raw = body.get(name)?;
    let value = match raw {
        Value::Number(number) => number.as_f64(),
        // A form posts a numeric string; anything else is malformed.
        Value::String(text) => text.trim().parse::<f64>().ok(),
        _ => None,
    }?;
    (value.is_finite() && value > 0.0).then_some(value)
}

#[cfg(test)]
mod tests {
    use super::*;

    async fn body_of(response: Response) -> Value {
        let bytes = axum::body::to_bytes(response.into_body(), 8192)
            .await
            .expect("body");
        serde_json::from_slice(&bytes).expect("json")
    }

    /// A flat answer keeps its own `success`, and its `data` is the caller's value, not an
    /// envelope wrapping another envelope. Both were live bugs: the shadowed `false` and the
    /// double-wrapped `data` each made a page talk to a shape that did not exist.
    #[tokio::test]
    async fn a_flat_answer_is_not_wrapped_twice() {
        let parsed = body_of(raw(json!({"success": false, "status": "pending"}))).await;
        assert_eq!(parsed["success"], json!(false), "the caller's false survives");
        assert_eq!(parsed["status"], json!("pending"));
        assert!(parsed.get("data").is_none(), "and no envelope was added");

        let list = body_of(raw(json!({"success": true, "data": ["a"], "details": []}))).await;
        assert!(list["data"].is_array(), "data is the array, not a wrapper");
        assert_eq!(list["data"][0], json!("a"));
    }

    /// The envelope's two keys are the contract: `success`, `data`, then the extras — and
    /// a caller cannot overwrite either by naming it in the extra map.
    #[tokio::test]
    async fn the_envelope_keeps_its_two_keys_and_refuses_overwrites() {
        let parsed = body_of(ok_with(
            json!([1]),
            json!({"success": "nope", "data": "nope", "stats": {"sent": 0}}),
        ))
        .await;
        assert_eq!(parsed["success"], json!(true), "a caller cannot unset success");
        assert_eq!(parsed["data"], json!([1]), "a caller cannot replace data");
        assert_eq!(parsed["stats"]["sent"], json!(0));
        assert_eq!(
            body_of(ok(json!(null))).await,
            json!({"success": true, "data": null})
        );
        assert_eq!(body_of(plain()).await, json!({"success": true}));
    }

    /// A missing value and a zero are different decisions, so a parse that failed is
    /// `None` rather than `0.0`: a cap of zero has two readings and both are wrong.
    #[test]
    fn a_rejected_number_is_absent_not_zero() {
        assert_eq!(positive(&json!({"limitUsd": 0}), "limitUsd"), None);
        assert_eq!(positive(&json!({"limitUsd": -3}), "limitUsd"), None);
        assert_eq!(positive(&json!({"limitUsd": "abc"}), "limitUsd"), None);
        assert_eq!(positive(&json!({"limitUsd": "2.5"}), "limitUsd"), Some(2.5));
        assert_eq!(positive(&json!({"limitUsd": 4}), "limitUsd"), Some(4.0));
        assert_eq!(flag(&json!({"enabled": false}), "enabled"), Some(false));
        assert_eq!(flag(&json!({}), "enabled"), None);
        assert_eq!(text(&json!({"name": "  "}), "name"), None);
    }

    /// A guard's refusal keeps its own 409 code, because a client branches on the code and
    /// not on the sentence: `SELF_DELETE` and `LAST_ADMIN` are different instructions.
    #[test]
    fn a_guard_refusal_is_a_409_with_its_own_code() {
        let err = conflict("LAST_ADMIN", "promote someone else first");
        assert_eq!(err.status(), 409);
        assert_eq!(err.code(), "LAST_ADMIN");
        assert_eq!(invalid("INVALID_BUDGET", "no").status(), 400);
        assert_eq!(not_found("Conversation").status(), 404);
    }
}
