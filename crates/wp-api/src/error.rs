//! **The single place that decides a status code.**
//!
//! Ported from `packages/utils/src/error-handler.ts` and the `protocolError` calls
//! in `apps/api/src/services/protocol-errors.ts`, with one structural change: the
//! decision happens once, here, instead of being re-derived at each of the ~42
//! call sites.
//!
//! ## Two envelopes, one status decision
//!
//! A dashboard client parses `{success:false,error:{code,message,retryable}}`
//! ([`wp_core::ErrorEnvelope`]). A protocol client parses its **own** envelope,
//! which `AGENTS.md` §11 trap 2 is about: Waypoint's shape breaks all five of them,
//! and a 429 labelled `authentication_error` tells a client to discard a working
//! key and stop retrying, exactly backwards. [`protocol_response`] therefore
//! delegates the body to [`wp_proto::error_body`], which is the one definition of
//! all five, and takes the status from *this* module so the class can never drift
//! from the code.
//!
//! ## The retry hint
//!
//! `Retry-After` is emitted for exactly one case: a `429` that has a real wait
//! behind it. A budget cap is a 429 where the wait is the rest of a billing period,
//! so a seconds header there would be a lie (`AGENTS.md` §9) — that is why
//! [`ApiError::rate_limited`] takes the hint as `Option` and budget refusals pass
//! `None`.

use axum::http::{header, HeaderValue, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::Json;
use serde_json::Value;
use wp_core::GatewayError;
use wp_proto::{error_body, ErrorOptions, Protocol};

/// An HTTP error, already classified.
///
/// `code` is a `&'static str` for the reason `wp_core::GatewayError::code` is: a
/// client branches on it, so it must not be constructible from a message.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ApiError {
    status: u16,
    code: &'static str,
    message: String,
    retry_after: Option<u64>,
}

impl ApiError {
    /// Build one. `status > 599` is clamped by [`StatusCode`], never trusted.
    pub fn new(status: u16, code: &'static str, message: impl Into<String>) -> Self {
        Self {
            status,
            code,
            message: message.into(),
            retry_after: None,
        }
    }

    /// 401: this credential is not valid.
    pub fn unauthorized(code: &'static str, message: impl Into<String>) -> Self {
        Self::new(401, code, message)
    }

    /// 403: the credential is valid and does not permit this.
    ///
    /// Distinct from a 401 on purpose: a 401 tells the client to throw the
    /// credential away, and a model-policy or MCP-permission refusal must not.
    pub fn forbidden(code: &'static str, message: impl Into<String>) -> Self {
        Self::new(403, code, message)
    }

    /// 400: the request itself is malformed.
    pub fn bad_request(code: &'static str, message: impl Into<String>) -> Self {
        Self::new(400, code, message)
    }

    /// 404: no such row, or not yours. The two answer the same on purpose.
    pub fn not_found(message: impl Into<String>) -> Self {
        Self::new(404, "NOT_FOUND", message)
    }

    /// 413: the body is over `gateway.maxBodyMb`. The code is the one the
    /// OpenAI envelope spells, so a client sees the same string from both layers.
    pub fn too_large(message: impl Into<String>) -> Self {
        Self::new(413, wp_proto::error::CODE_REQUEST_TOO_LARGE, message)
    }

    /// 429: slow down. `retry_after` is whole seconds, and `None` for a cap whose
    /// wait is a billing period rather than a window.
    pub fn rate_limited(code: &'static str, message: impl Into<String>, retry_after: Option<u64>) -> Self {
        Self { retry_after, ..Self::new(429, code, message) }
    }

    /// 503: a dependency that is configured but not answering.
    pub fn unavailable(code: &'static str, message: impl Into<String>) -> Self {
        Self::new(503, code, message)
    }

    /// 500: a bug. `message` must already be free of values — it reaches a client.
    pub fn internal(message: impl Into<String>) -> Self {
        Self::new(500, "INTERNAL_ERROR", message)
    }

    /// The stable machine code.
    pub const fn code(&self) -> &'static str {
        self.code
    }

    /// The status, as a number, so a caller can pass it to [`protocol_response`].
    pub const fn status(&self) -> u16 {
        self.status
    }

    /// The sentence a client shows.
    pub fn message(&self) -> &str {
        &self.message
    }

    /// The wait, when this refusal has a real one.
    pub const fn retry_after(&self) -> Option<u64> {
        self.retry_after
    }

    /// The status as axum's type, saturating to 500 for a nonsense number.
    fn http_status(&self) -> StatusCode {
        StatusCode::from_u16(self.status).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR)
    }
}

impl IntoResponse for ApiError {
    /// The **dashboard** envelope, plus `Retry-After` when there is a real wait.
    fn into_response(self) -> Response {
        let mut response = (self.http_status(), Json(self.envelope())).into_response();
        if let Some(seconds) = self.retry_after {
            if let Ok(value) = HeaderValue::from_str(&seconds.to_string()) {
                response.headers_mut().insert(header::RETRY_AFTER, value);
            }
        }
        response
    }
}

impl ApiError {
    /// The `{success:false,error:{code,message,retryable}}` body.
    ///
    /// `retryable` is true only for a 429: telling a client to retry a 400 is a
    /// loop, and telling it to retry a 503 with no hint is a thundering herd.
    pub fn envelope(&self) -> Value {
        serde_json::json!({
            "success": false,
            "error": {
                "code": self.code,
                "message": self.message,
                "retryable": self.status == 429,
            },
        })
    }
}

/// The status code for a [`GatewayError`], decided here and nowhere else.
pub const fn gateway_status(err: &GatewayError) -> u16 {
    match err {
        // The instance is misconfigured and the request would work once an operator
        // sets the variable, which is a 503 rather than a 500 (`AGENTS.md` §9).
        GatewayError::EncryptionUnavailable => 503,
        GatewayError::InvalidCiphertext { .. }
        | GatewayError::InvalidKey { .. }
        | GatewayError::Internal { .. } => 500,
        GatewayError::Validation { .. } => 400,
        GatewayError::RateLimited { .. } => 429,
    }
}

/// A [`GatewayError`] as an [`ApiError`], keeping its stable code.
pub fn from_gateway(err: &GatewayError) -> ApiError {
    ApiError {
        retry_after: wp_core::retry_after_seconds(err),
        ..ApiError::new(gateway_status(err), err.code(), err.to_string())
    }
}

/// A protocol surface's error response.
///
/// The **body** comes from [`wp_proto::error_body`] so all five envelopes stay one
/// definition, and the status comes from the caller so `class_of` and the code
/// cannot disagree. `opts` is meaningful on the OpenAI envelope only; the other
/// three have closed vocabularies.
pub fn protocol_response(
    protocol: Protocol,
    status: u16,
    message: &str,
    opts: ErrorOptions<'_>,
) -> Response {
    let body = error_body(protocol, status, message, opts);
    let code = StatusCode::from_u16(status).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR);
    (code, Json(body)).into_response()
}

/// A [`GatewayError`] rendered in `protocol`'s own envelope.
pub fn gateway_protocol_response(protocol: Protocol, err: &GatewayError) -> Response {
    protocol_response(
        protocol,
        gateway_status(err),
        &err.to_string(),
        ErrorOptions::new().code(err.code()),
    )
}

impl From<GatewayError> for ApiError {
    fn from(err: GatewayError) -> Self {
        from_gateway(&err)
    }
}

impl From<wp_admin::Error> for ApiError {
    /// `wp-admin` already classifies: a rejected value is 400, an unanswered
    /// dependency is 502. Its `code()` is kept so `INVALID_BUDGET` survives.
    fn from(err: wp_admin::Error) -> Self {
        ApiError::new(err.status(), err.code(), err.to_string())
    }
}

impl From<wp_adapters::RouteError> for ApiError {
    /// `RouteError::status()` is the documented mapping (499 for an abort, 403 for
    /// a provider allow-list that admits nothing, the upstream status otherwise).
    fn from(err: wp_adapters::RouteError) -> Self {
        let code = if err.is_abort() {
            "CLIENT_ABORT"
        } else if matches!(err, wp_adapters::RouteError::ConnectionNotAllowed { .. }) {
            "connection_not_allowed"
        } else {
            "provider_error"
        };
        ApiError::new(err.status(), code, err.to_string())
    }
}

impl From<wp_auth::VerifyError> for ApiError {
    fn from(err: wp_auth::VerifyError) -> Self {
        ApiError::new(err.status(), err.code(), err.code())
    }
}

impl From<wp_db::Error> for ApiError {
    /// A database failure is a 503 rather than a 500: the request would work once
    /// Postgres answers, and the body says nothing about the statement.
    fn from(err: wp_db::Error) -> Self {
        ApiError::unavailable("DATABASE_UNAVAILABLE", err.to_string())
    }
}

impl From<sqlx::Error> for ApiError {
    fn from(err: sqlx::Error) -> Self {
        ApiError::unavailable("DATABASE_UNAVAILABLE", err.to_string())
    }
}

impl From<wp_features::ExecError> for ApiError {
    /// The executor produced no turn at all, which is an upstream failure.
    fn from(err: wp_features::ExecError) -> Self {
        ApiError::new(502, "api_error", err.message().to_owned())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The status decision lives in one place, and the mapping is the documented
    /// one — a missing encryption key is **503** (the instance is misconfigured and
    /// the request would work after a fix), never 500.
    #[test]
    fn one_gateway_error_maps_to_one_status() {
        assert_eq!(gateway_status(&GatewayError::EncryptionUnavailable), 503);
        assert_eq!(gateway_status(&GatewayError::validation("email", "must be an email")), 400);
        assert_eq!(gateway_status(&GatewayError::RateLimited { retry_after_secs: 3 }), 429);
        assert_eq!(gateway_status(&GatewayError::internal("boom")), 500);

        let limited = from_gateway(&GatewayError::RateLimited { retry_after_secs: 7 });
        assert_eq!(limited.retry_after(), Some(7), "a real wait is stated");
        assert_eq!(limited.envelope()["error"]["retryable"], serde_json::json!(true));

        // An encryption failure carries no wait: retrying it is the one thing that
        // cannot help until an operator acts.
        let key = from_gateway(&GatewayError::EncryptionUnavailable);
        assert_eq!(key.retry_after(), None);
        assert_eq!(key.envelope()["error"]["retryable"], serde_json::json!(false));
        assert_eq!(key.code(), "ENCRYPTION_UNAVAILABLE");
    }

    /// The envelope follows the **status**, per protocol. A 429 is never labelled
    /// an authentication failure: that tells a client to discard a working key.
    #[test]
    fn a_protocol_error_uses_its_own_envelope_and_never_mislabels_a_429() {
        let openai = protocol_response(Protocol::OpenAi, 429, "slow down", ErrorOptions::new());
        assert_eq!(openai.status(), 429);
        let anthropic = protocol_response(Protocol::Anthropic, 429, "slow down", ErrorOptions::new());
        let ollama = protocol_response(Protocol::Ollama, 429, "slow down", ErrorOptions::new());
        for response in [openai, anthropic, ollama] {
            assert_eq!(response.status(), StatusCode::TOO_MANY_REQUESTS);
        }
        // The OpenAI 429 spells a rate limit; the body is the shared one definition.
        let body = error_body(Protocol::OpenAi, 429, "slow down", ErrorOptions::new());
        assert_eq!(body["error"]["type"], serde_json::json!("rate_limit_error"));
        let auth = error_body(Protocol::OpenAi, 401, "nope", ErrorOptions::new());
        assert_eq!(auth["error"]["code"], serde_json::json!("invalid_api_key"));
        // Ollama has no classification at all, which is why it cannot be misread.
        let plain = error_body(Protocol::Ollama, 429, "slow down", ErrorOptions::new());
        assert_eq!(plain, serde_json::json!({ "error": "slow down" }));
    }

    /// A 413 carries the code the OpenAI envelope documents, so the admission layer
    /// and the renderer cannot disagree about it.
    #[test]
    fn a_size_cap_keeps_its_documented_code() {
        let err = ApiError::too_large("body is 30 MB");
        assert_eq!(err.status(), 413);
        assert_eq!(err.code(), wp_proto::error::CODE_REQUEST_TOO_LARGE);
        let body = error_body(Protocol::OpenAi, 413, "too big", ErrorOptions::new());
        assert_eq!(body["error"]["code"], serde_json::json!("request_too_large"));
    }
}
