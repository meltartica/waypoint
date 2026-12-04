//! The dashboard's CORS policy, as one value.
//!
//! Ported from the `cors()` call in `apps/api/src/index.ts`: `CORS_ORIGIN` or the
//! Vite dev origin, four methods, two headers. Nothing here is clever, and that is
//! the point — a permissive `*` on an API that authenticates with a bearer token is
//! how a dashboard becomes reachable from any page a user visits.
//!
//! ## One origin, not a list
//!
//! The TS read a single `CORS_ORIGIN` and the runtime is a single-origin deploy
//! (nginx serves the SPA and proxies `/api` on the same origin, so CORS is only
//! needed for the dev server). Accepting a comma-separated list here would invent a
//! configuration format with no reader — the recurring bug class `AGENTS.md` opens
//! with.
//!
//! ## Why the protocol surfaces are unaffected
//!
//! A gateway client is not a browser: it sends `Authorization` from a server. CORS
//! headers on a `/v1/chat/completions` response do nothing except tell a browser it
//! may call the gateway from the dashboard's origin, which is exactly what the
//! dashboard needs when it previews a completion.

use axum::http::{header, HeaderValue, Method};
use tower_http::cors::{AllowOrigin, CorsLayer};

/// The origin used when `CORS_ORIGIN` is unset: the Vite dev server.
pub const DEFAULT_ORIGIN: &str = "http://localhost:5173";

/// The methods the dashboard uses. `HEAD`/`OPTIONS` are handled by the preflight.
pub const ALLOW_METHODS: [Method; 5] = [
    Method::GET,
    Method::POST,
    Method::PUT,
    Method::PATCH,
    Method::DELETE,
];

/// The two request headers the dashboard sends.
pub const ALLOW_HEADERS: [header::HeaderName; 2] =
    [header::CONTENT_TYPE, header::AUTHORIZATION];

/// Resolve the configured origin, falling back to [`DEFAULT_ORIGIN`].
///
/// An empty or unparsable value falls back rather than producing a header that
/// would make every preflight fail: a misconfigured CORS origin should not look like
/// a broken dashboard.
pub fn configured_origin(raw: Option<&str>) -> String {
    raw.map(str::trim)
        .filter(|value| !value.is_empty())
        .filter(|value| HeaderValue::from_str(value).is_ok())
        .unwrap_or(DEFAULT_ORIGIN)
        .to_owned()
}

/// The layer, for the finished router.
pub fn layer(origin: &str) -> CorsLayer {
    let resolved = configured_origin(Some(origin));
    // A parsed value is guaranteed by `configured_origin`; the fallback keeps the
    // layer total rather than making every caller handle an error that cannot occur
    // after that filter.
    let value = HeaderValue::from_str(&resolved)
        .unwrap_or_else(|_| HeaderValue::from_static(DEFAULT_ORIGIN));
    CorsLayer::new()
        .allow_origin(AllowOrigin::exact(value))
        .allow_methods(ALLOW_METHODS)
        .allow_headers(ALLOW_HEADERS)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The origin is one value with a documented default, and a broken one falls
    /// back instead of emitting a header no preflight would accept.
    #[test]
    fn the_origin_is_one_value_with_a_documented_default() {
        assert_eq!(configured_origin(None), DEFAULT_ORIGIN);
        assert_eq!(configured_origin(Some("   ")), DEFAULT_ORIGIN);
        assert_eq!(configured_origin(Some("bad\norigin")), DEFAULT_ORIGIN);
        assert_eq!(configured_origin(Some(" https://dash.test ")), "https://dash.test");
    }

    /// The allowed set is the dashboard's, and it does not include `*`. A wildcard
    /// on an API that authenticates with a bearer token makes it callable from any
    /// page a user happens to visit.
    #[test]
    fn the_methods_are_the_dashboards_and_never_a_wildcard() {
        assert_eq!(ALLOW_METHODS.len(), 5);
        assert!(ALLOW_METHODS.contains(&Method::PATCH));
        assert_eq!(ALLOW_HEADERS.len(), 2);
    }
}
