//! Shared plumbing for the public surfaces: the caller, the gates, the body.
//!
//! ## Why every handler reads its own body
//!
//! `axum::Json` rejects a malformed body with axum's own `{message:…}` response. On a
//! protocol surface that body is a **client-visible protocol violation**: an OpenAI SDK
//! parses `{error:{message,type,param,code}}` and an Ollama client parses `{error:"…"}`.
//! `AGENTS.md` §11 trap 2 is the general rule, and it applies to the extractor as much as
//! to a handler, so [`json_body`] does the read and the caller renders the refusal in its
//! own envelope.
//!
//! ## Why the gates are functions and not layers
//!
//! A permission check must answer in the **same** envelope as the surface it guards: a
//! dashboard `{success:false}` on `/v1/messages` is exactly the bug trap 2 describes. So
//! the check returns a [`CallerError`] and the surface decides how to spell it. There is
//! one implementation of "which permission" ([`require`]) and five renderings of "refused".
//!
//! ## Cancellation is a flag, not a future
//!
//! [`wp_stream::Cancellation`] is the crate's own "the client is gone" flag: cheap to
//! clone, cheap to test, and already the type the frame guard uses. A request that
//! arrives pre-cancelled is the only way to prove the abort path without a socket, which
//! is why [`cancellation`] reads it from the request **extensions** when a layer put one
//! there and otherwise mints a live flag.


use axum::body::Bytes;
use axum::extract::Request;
use axum::http::{header, HeaderValue, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::Json;
use serde_json::{json, Value};
use wp_proto::{error_body, ErrorOptions, Protocol};
use wp_stream::Cancellation;
use wp_types::{Caller, Permission};

pub mod auth;

pub use auth::{ConfigAuth, DashboardAuth, GeminiAuth, ProtocolAuth, RequestCancellation};

/// A refusal on a **dashboard** surface: `{success:false,error:{code,message}}`.
///
/// The protocol surfaces do not use this — they call [`protocol_error`] — but `/auth`,
/// `/account`, `/legal`, `/v1/gateway-keys` and `/config` are dashboard surfaces even
/// though they live under the public mount (they are reached with a JWT or with no
/// credential at all), and the dashboard's contract is `wp_core::ErrorEnvelope`'s shape.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CallerError {
    /// The HTTP status.
    pub status: u16,
    /// A stable machine code a client branches on.
    pub code: &'static str,
    /// The sentence a person reads.
    pub message: String,
    /// The wait a rate-limit refusal carries, in whole seconds. Kept so a refusal that came
    /// from the key-policy gate keeps its `Retry-After` instead of silently losing it.
    pub retry_after: Option<u64>,
}

impl CallerError {
    /// Build one.
    pub fn new(status: u16, code: &'static str, message: impl Into<String>) -> Self {
        Self {
            status,
            code,
            message: message.into(),
            retry_after: None,
        }
    }

    /// 401: no credential, or one that does not verify.
    pub fn unauthorized(message: impl Into<String>) -> Self {
        Self::new(401, "UNAUTHENTICATED", message)
    }

    /// 403: the credential is valid and does not permit this.
    pub fn forbidden(message: impl Into<String>) -> Self {
        Self::new(403, "FORBIDDEN", message)
    }

    /// 400: the request itself is malformed.
    pub fn bad_request(code: &'static str, message: impl Into<String>) -> Self {
        Self::new(400, code, message)
    }

    /// 404: no such row, or not yours. The two answer the same on purpose.
    pub fn not_found(message: impl Into<String>) -> Self {
        Self::new(404, "NOT_FOUND", message)
    }

    /// 409: a unique column already holds this value.
    pub fn conflict(code: &'static str, message: impl Into<String>) -> Self {
        Self::new(409, code, message)
    }

    /// 503: a dependency that is configured but not answering.
    pub fn unavailable(code: &'static str, message: impl Into<String>) -> Self {
        Self::new(503, code, message)
    }

    /// The dashboard envelope, with `retryable` true only for a 429.
    pub fn envelope(&self) -> Value {
        json!({
            "success": false,
            "error": {
                "code": self.code,
                "message": self.message,
                "retryable": self.status == 429,
            },
        })
    }

    /// The same refusal in a protocol surface's own envelope.
    ///
    /// Trap 2: never `{success:false}` on a protocol surface, and never a class that
    /// misdescribes the status.
    pub fn in_protocol(&self, protocol: Protocol) -> Response {
        let mut response = protocol_error(protocol, self.status, &self.message, self.code);
        self.stamp_retry_after(&mut response);
        response
    }

    /// `Retry-After`, when this refusal has a real wait.
    ///
    /// Kept because the key-policy gate produces a 429 with one, and dropping it on the way
    /// to a protocol envelope would leave a client with no wait at all. Never invented for
    /// the other statuses: a budget cap deliberately has none.
    fn stamp_retry_after(&self, response: &mut Response) {
        if let Some(seconds) = self.retry_after {
            set_header(response, "retry-after", &seconds.to_string());
        }
    }
}

impl IntoResponse for CallerError {
    fn into_response(self) -> Response {
        let status = StatusCode::from_u16(self.status).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR);
        let mut response = (status, Json(self.envelope())).into_response();
        self.stamp_retry_after(&mut response);
        response
    }
}

impl From<crate::error::ApiError> for CallerError {
    /// A policy refusal is an `ApiError`; the wait travels with it rather than being dropped
    /// by the conversion.
    fn from(err: crate::error::ApiError) -> Self {
        Self {
            status: err.status(),
            code: err.code(),
            message: err.message().to_owned(),
            retry_after: err.retry_after(),
        }
    }
}

impl From<wp_auth::VerifyError> for CallerError {
    /// A token that does not verify is a 401 with the verifier's own stable code, so a
    /// client can tell "expired" from "revoked" without reading prose.
    fn from(err: wp_auth::VerifyError) -> Self {
        Self::new(err.status(), err.code(), err.code())
    }
}

impl CallerError {
    /// 500: a session could not be issued, which is a bug rather than a refusal.
    pub fn session_unavailable() -> Self {
        Self::new(500, "INTERNAL_ERROR", "The session could not be issued.")
    }
}

/// A refusal rendered in `protocol`'s envelope.
pub fn protocol_error(
    protocol: Protocol,
    status: u16,
    message: &str,
    code: &'static str,
) -> Response {
    let body = error_body(protocol, status, message, ErrorOptions::new().code(code));
    let status = StatusCode::from_u16(status).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR);
    (status, Json(body)).into_response()
}

/// The caller the guards put on the request.
pub fn caller(request: &Request) -> Result<Caller, CallerError> {
    request
        .extensions()
        .get::<Caller>()
        .cloned()
        .ok_or_else(|| CallerError::unauthorized("Sign in to use this page."))
}

/// The caller's session id, for "which row is me" in the session list.
///
/// Carried on the request by the guard as a separate extension because [`Caller`] is
/// deliberately identity-only: the session id is a *credential* fact, and putting it on
/// the caller would invite a handler to trust it as an authorization one.
pub fn session_id(request: &Request) -> Option<String> {
    request
        .extensions()
        .get::<SessionClaim>()
        .map(|claim| claim.0.clone())
}

/// The session a request was authenticated with.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SessionClaim(pub String);

/// Refuse unless the caller holds `permission`.
pub fn require(caller: &Caller, permission: Permission) -> Result<(), CallerError> {
    if caller.may(permission) {
        Ok(())
    } else {
        Err(CallerError::forbidden(format!(
            "This account does not hold {}.",
            permission.as_str()
        )))
    }
}

/// The body, read bounded and parsed as JSON.
///
/// An empty body is `{}`, which is what several clients send for a no-argument POST.
pub async fn json_body(request: Request, limit: usize) -> Result<Value, CallerError> {
    let bytes: Bytes = axum::body::to_bytes(request.into_body(), limit)
        .await
        .map_err(|_| CallerError::bad_request("INVALID_BODY", "The request body could not be read."))?;
    if bytes.is_empty() {
        return Ok(json!({}));
    }
    serde_json::from_slice(&bytes)
        .map_err(|err| CallerError::bad_request("INVALID_JSON", format!("The request body is not JSON: {err}")))
}

/// The cancellation flag for this request.
pub fn cancellation(request: &Request) -> Cancellation {
    request
        .extensions()
        .get::<Cancellation>()
        .cloned()
        .unwrap_or_default()
}

/// `Cache-Control: no-store`, which `AGENTS.md` §9 pins for the public legal mount.
pub fn no_store(response: &mut Response) {
    response
        .headers_mut()
        .insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
}

/// Attach a header, ignoring a value a header cannot hold.
pub fn set_header(response: &mut Response, name: &'static str, value: &str) {
    if let Ok(value) = HeaderValue::from_str(value) {
        response.headers_mut().insert(name, value);
    }
}

/// A `200 {success:true,data}` response.
pub fn ok(data: Value) -> Response {
    Json(json!({ "success": true, "data": data })).into_response()
}

/// A `200 {success:true}` response, for a delete with nothing to return.
pub fn ok_empty() -> Response {
    Json(json!({ "success": true })).into_response()
}

/// A dashboard failure as a response.
pub fn fail(err: CallerError) -> Response {
    err.into_response()
}

#[cfg(test)]
mod tests {
    use super::*;

    /// **Invariant 3, the dashboard side.** A refusal on a protocol surface is spelled in
    /// that protocol's envelope, and the class follows the status: a 429 is never labelled
    /// an authentication failure, which would tell a client to discard a working key.
    #[test]
    fn one_refusal_is_rerendered_in_each_surface_own_envelope() {
        let refusal = CallerError::new(429, "rate_limit_exceeded", "slow down");
        let openai = refusal.in_protocol(Protocol::OpenAi);
        assert_eq!(openai.status(), StatusCode::TOO_MANY_REQUESTS);
        let body = error_body(Protocol::OpenAi, 429, &refusal.message, ErrorOptions::new());
        assert_eq!(body["error"]["type"], json!("rate_limit_error"));
        assert_eq!(body["error"]["message"], json!("slow down"));
        assert!(body.get("success").is_none(), "never the dashboard envelope");

        let anthropic = error_body(Protocol::Anthropic, 429, "slow down", ErrorOptions::new());
        assert_eq!(anthropic["type"], json!("error"));
        assert_eq!(anthropic["error"]["type"], json!("rate_limit_error"));

        let gemini = error_body(Protocol::Gemini, 429, "slow down", ErrorOptions::new());
        assert_eq!(gemini["error"]["status"], json!("RESOURCE_EXHAUSTED"));
        assert_eq!(gemini["error"]["code"], json!(429));

        let ollama = error_body(Protocol::Ollama, 429, "slow down", ErrorOptions::new());
        assert_eq!(ollama, json!({"error": "slow down"}));
    }

    /// The dashboard envelope keeps its own shape, including `retryable` only on a 429.
    #[test]
    fn a_dashboard_refusal_keeps_the_documented_shape() {
        let err = CallerError::new(503, "CAPTCHA_UNAVAILABLE", "the check is down");
        let body = err.envelope();
        assert_eq!(body["success"], json!(false));
        assert_eq!(body["error"]["code"], json!("CAPTCHA_UNAVAILABLE"));
        assert_eq!(body["error"]["retryable"], json!(false), "a 503 is not a retry hint");
    }

    /// A key-policy 429 keeps its wait through the conversion into a refusal, on **both**
    /// envelopes. Dropping it left a client with no `Retry-After` at all, which is the one
    /// header every client in this ecosystem backs off on.
    #[test]
    fn a_policy_refusal_keeps_its_retry_after_on_every_envelope() {
        let policy = crate::error::ApiError::rate_limited("rate_limit_exceeded", "slow down", Some(30));
        let refusal = CallerError::from(policy);
        assert_eq!(refusal.retry_after, Some(30), "the wait survived the conversion");
        assert_eq!(refusal.status, 429);

        let protocol = refusal.in_protocol(Protocol::Anthropic);
        assert_eq!(
            protocol.headers().get("retry-after").map(|value| value.as_bytes()),
            Some(&b"30"[..]),
            "a protocol refusal is not allowed to lose the wait"
        );
        let dashboard = refusal.into_response();
        assert_eq!(
            dashboard.headers().get("retry-after").map(|value| value.as_bytes()),
            Some(&b"30"[..])
        );
    }
}
