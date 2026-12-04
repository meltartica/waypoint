//! Access logging: `honoLogger` becomes `tower-http`'s `TraceLayer`.
//!
//! The TS logger wrote one line per request with method, path, status and duration.
//! `TraceLayer` produces the same facts through `tracing`, which is the only logging
//! implementation in this workspace — and the format decision (JSON in production,
//! pretty in development) stays in `wp-core`'s [`LogConfig`], so there is still
//! exactly one place that decides how a log line looks.
//!
//! ## What is not logged
//!
//! A query string and a request body. Query strings carry `?key=` on the Gemini
//! surface, and bodies carry prompts and attachments. The access log records the
//! **path**, and `wp-core::redact` is the rule for the few fields that do get
//! written.
//!
//! ## Why this is a `Router` transform and not a `Layer` value
//!
//! `TraceLayer::new_for_http()`'s type is a mouthful of generics that no caller
//! needs to name, and naming it in a signature would tie every call site to a
//! tower-http minor version. [`with_trace`] takes and returns the router instead.

use axum::Router;
use tower_http::trace::{DefaultMakeSpan, DefaultOnResponse, TraceLayer};
use tracing::Level;
use wp_core::LogConfig;

/// Install the process's log subscriber. `false` when one was already installed.
///
/// Delegates to [`wp_core::LogConfig::install`] so the format and level rules
/// (`LOG_FORMAT`, `LOG_LEVEL`, `NODE_ENV`) live in one crate rather than being
/// re-derived in every binary.
pub fn install(config: LogConfig) -> bool {
    config.install()
}

/// Attach the access log, as the innermost of the cross-cutting layers.
///
/// Innermost so the span carries the request id ([`crate::middleware::request_id`])
/// and so a rejection from admission is logged by the layer that rejected it, not
/// twice.
pub fn with_trace(app: Router) -> Router {
    app.layer(
        TraceLayer::new_for_http()
            .make_span_with(DefaultMakeSpan::new().level(Level::INFO))
            .on_response(DefaultOnResponse::new().level(Level::INFO)),
    )
}
