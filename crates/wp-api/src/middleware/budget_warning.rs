//! Where a budget warning reaches the response, on every protocol's own envelope.
//!
//! `protocol-auth.ts` sets `X-Waypoint-Budget-Warning` before the handler runs, so
//! the header lands on streaming responses too. Axum extractors cannot touch the
//! response, so a request-scoped slot carries the value from authentication to this
//! one middleware, installed on the router itself (tests mount the same router).

use std::sync::{Arc, Mutex};

use axum::extract::Request;
use axum::http::{HeaderName, HeaderValue};
use axum::middleware::Next;
use axum::response::Response;

use crate::error::ApiError;
use crate::middleware::generation::is_generation_path;
use crate::middleware::protocol_auth::PolicyVerdict;
use crate::state::AppState;
use crate::wiring::budget::verdict;

const HEADER: &str = "x-waypoint-budget-warning";

/// One request's warning, shared between the extractor that decides it and the middleware.
#[derive(Clone, Default)]
pub struct BudgetWarningSlot(Arc<Mutex<Option<String>>>);

impl BudgetWarningSlot {
    /// Record the warning; the middleware stamps it once the handler returns.
    pub fn set(&self, value: String) {
        *self.0.lock().unwrap_or_else(|poison| poison.into_inner()) = Some(value);
    }

    fn take(&self) -> Option<String> {
        self.0.lock().unwrap_or_else(|poison| poison.into_inner()).take()
    }
}

/// Turn a policy verdict into `Ok(warning)` or the refusal error.
pub fn decode(verdict: PolicyVerdict) -> Result<Option<String>, ApiError> {
    match verdict {
        PolicyVerdict::Allow => Ok(None),
        PolicyVerdict::Warn(value) => Ok(Some(value)),
        PolicyVerdict::Refuse(err) => Err(err),
    }
}

/// Put a warning into this request's slot, when there is one and the router installed it.
pub fn attach(parts: &mut axum::http::request::Parts, warning: Option<String>) {
    if let (Some(slot), Some(value)) = (parts.extensions.get::<BudgetWarningSlot>(), warning) {
        slot.set(value);
    }
}

/// Put the header on a finished response. Non-visible-ASCII becomes `?`, so a key
/// name can never inject a header fold or a newline.
pub fn apply(response: &mut Response, value: &str) {
    let clean: String = value
        .chars()
        .map(|c| if (' '..='~').contains(&c) { c } else { '?' })
        .collect();
    if let Ok(header) = HeaderValue::from_str(&clean) {
        response
            .headers_mut()
            .insert(HeaderName::from_static(HEADER), header);
    }
}

/// The middleware: install a slot, run the handler, stamp the warning on its response.
pub async fn stamp(mut request: Request, next: Next) -> Response {
    let slot = BudgetWarningSlot::default();
    request.extensions_mut().insert(slot.clone());
    let mut response = next.run(request).await;
    if let Some(value) = slot.take() {
        apply(&mut response, &value);
    }
    response
}

/// Evaluate a dashboard caller's generation budgets and record any warning on the request.
pub async fn guard_dashboard_parts(
    state: &Arc<AppState>,
    parts: &mut axum::http::request::Parts,
    user_id: &str,
) -> Result<(), ApiError> {
    let warning = guard_dashboard(state, parts.uri.path(), user_id).await?;
    attach(parts, warning);
    Ok(())
}

/// Evaluate the user and instance budgets for a dashboard-JWT generation caller.
/// `Ok(None)` means allow; `Err` is the protocol refusal, including 502 on a failed read.
pub async fn guard_dashboard(
    state: &Arc<AppState>,
    path: &str,
    user_id: &str,
) -> Result<Option<String>, ApiError> {
    if !is_generation_path(path) {
        return Ok(None);
    }
    let statuses = state
        .admin
        .budgets
        .statuses_for_user(user_id, state.admin.clock.now())
        .await
        .map_err(|err| ApiError::new(502, "UPSTREAM_UNAVAILABLE", err.to_string()))?;
    decode(verdict(&statuses))
}
