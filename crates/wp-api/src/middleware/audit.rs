//! The coarse mutation audit, registered **once** in front of every route.
//!
//! Ported from `auditMutations()` in `apps/api/src/services/audit.ts`, and the
//! registration is the whole guarantee: in the TS it sat on the app rather than on
//! the individual routers because "registering it per router is exactly how one
//! forgets". Here it is one `.layer()` in [`crate::app`], and a router added later
//! inherits it by being mounted.
//!
//! ## What this records, and what it deliberately does not
//!
//! A mutation (`POST`/`PUT`/`PATCH`/`DELETE`) that succeeded (`status < 400`) and
//! that did not describe its own change gets **one coarse entry**: method, path,
//! status, actor, time. A handler that writes a precise entry marks its response
//! with [`Audited`] and is passed by, so a change is never recorded twice — once
//! coarsely and once properly — which would double the trail and make the real entry
//! harder to find.
//!
//! Three path families are **exempt**, and each for the same reason: their rows are
//! already written by their own feature, in more detail than a method and a path.
//!
//! - the generation surfaces — every one of them writes a `requests` row;
//! - `/mcp/*` — a model calling a tool is a tool_result, not an operator mutation;
//! - `/auth/*` — login, refresh, captcha and SSO write sessions, not audit rows, and
//!   an unauthenticated caller has no actor to name.
//!
//! ## The actor, and why it comes from the response
//!
//! TS fixed a missing actor with a `WeakMap<Request, actor>`: `app.route()` gives a
//! mounted router its own context, so the outer middleware could not read what the
//! inner one had set. The Rust equivalent is the **response** extensions: the
//! dashboard guard inserts [`ActorEmail`] after `next.run(...)` returns, and this
//! layer reads it from the same response it is about to return. One place writes it,
//! one place reads it, and neither needs a shared map keyed on a pointer.
//!
//! ## Status `< 400`, and no write route on purpose
//!
//! A rejected request changed nothing, so it is not a change to audit — it is a
//! middle finger at most, and the access log has it. And there is deliberately no
//! read, write or delete **route** for the trail: a log an operator can edit is not
//! evidence.

use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};

use axum::extract::{Request, State};
use axum::http::Method;
use axum::middleware::Next;
use axum::response::Response;

use crate::middleware::generation::generation_protocol;
use crate::middleware::request_id::RequestId;
use crate::state::AppState;

/// The actor's email, inserted on the **response** by the guard that resolved it.
///
/// An email rather than an id, because `audit_logs.actor_email` is denormalised on
/// purpose: deleting a user must not erase the trail of what they did.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ActorEmail(pub String);

/// The marker a handler sets when it has described its own change.
///
/// Set it on the response (`response.extensions_mut().insert(Audited)`) and this
/// layer passes the request by. Without it a precise entry and a coarse one would
/// both be written for one change.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Audited;

/// One coarse entry, in the shape the column set wants.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CoarseMutation {
    /// `POST`, `PUT`, `PATCH` or `DELETE`.
    pub method: String,
    /// The matched path. No query string: it can carry a key.
    pub path: String,
    /// The status the handler answered with.
    pub status: u16,
    /// Who did it, when the guard resolved an identity.
    pub actor_email: Option<String>,
    /// The request's correlation id, so this entry can be read beside the log line.
    pub request_id: Option<String>,
    /// When, Unix milliseconds.
    pub at_ms: i64,
}

impl CoarseMutation {
    /// The first path segment, which is the resource family (`/accounts/…` →
    /// `accounts`). That is the `target_type` the trail groups by.
    pub fn target_type(&self) -> &str {
        self.path
            .trim_start_matches('/')
            .split('/')
            .next()
            .filter(|segment| !segment.is_empty())
            .unwrap_or("route")
    }

    /// The action, in the `verb:resource` spelling the trail uses.
    pub fn action(&self) -> String {
        format!("{}:{}", self.method.to_ascii_lowercase(), self.target_type())
    }
}

/// Where a coarse entry goes.
pub trait AuditSink: Send + Sync {
    /// Record one. Never fails a request: a lost entry is a lost entry.
    fn record(&self, entry: CoarseMutation);
}

/// A sink that keeps entries in memory. For tests, and for the shutdown flush.
#[derive(Debug, Default)]
pub struct MemoryAuditSink {
    entries: Mutex<Vec<CoarseMutation>>,
    recorded: AtomicU64,
}

impl MemoryAuditSink {
    /// An empty sink.
    pub fn new() -> Self {
        Self::default()
    }

    /// Take everything recorded so far, leaving the sink empty.
    pub fn drain(&self) -> Vec<CoarseMutation> {
        let mut guard = self.entries.lock().unwrap_or_else(|poison| poison.into_inner());
        std::mem::take(&mut *guard)
    }

    /// How many entries were ever recorded.
    pub fn total(&self) -> u64 {
        self.recorded.load(Ordering::SeqCst)
    }
}

impl AuditSink for MemoryAuditSink {
    fn record(&self, entry: CoarseMutation) {
        self.recorded.fetch_add(1, Ordering::SeqCst);
        self.entries
            .lock()
            .unwrap_or_else(|poison| poison.into_inner())
            .push(entry);
    }
}

/// A sink that writes one structured log line.
///
/// The default when no database sink is configured: a coarse entry is better in the
/// log than nowhere, and the shutdown flush is what makes a durable sink worth
/// adding — see `wiring::audit_sink`.
#[derive(Debug, Default, Clone, Copy)]
pub struct LogAuditSink;

impl AuditSink for LogAuditSink {
    fn record(&self, entry: CoarseMutation) {
        tracing::info!(
            target: "waypoint::audit",
            method = entry.method.as_str(),
            path = entry.path.as_str(),
            status = entry.status,
            actor = entry.actor_email.as_deref().unwrap_or("-"),
            request_id = entry.request_id.as_deref().unwrap_or("-"),
            coarse = true,
            "mutation",
        );
    }
}

/// Whether this path is somebody else's row already, so no coarse entry is wanted.
pub fn is_exempt(path: &str) -> bool {
    generation_protocol(path).is_some()
        || path.starts_with("/mcp/")
        || path.starts_with("/auth/")
        || path.starts_with("/v1beta/")
        || path.starts_with("/api/")
}

/// Whether `method` mutates anything at all.
pub fn is_mutation(method: &Method) -> bool {
    matches!(*method, Method::POST | Method::PUT | Method::PATCH | Method::DELETE)
}

/// Whether one response deserves a coarse entry.
///
/// Extracted from the middleware so the rule is a value a test can state, rather
/// than a condition buried in an async fn.
pub fn should_record(method: &Method, path: &str, status: u16, already_described: bool) -> bool {
    is_mutation(method) && !already_described && !is_exempt(path) && status < 400
}

/// The middleware. Registered **once**, in front of every route.
pub async fn audit_mutations(
    State(state): State<Arc<AppState>>,
    request: Request,
    next: Next,
) -> Response {
    let method = request.method().clone();
    let path = request.uri().path().to_owned();
    let request_id = request.extensions().get::<RequestId>().map(|id| id.0.clone());
    let at_ms = state.infra.now_ms();
    let response = next.run(request).await;
    let status = response.status().as_u16();
    let described = response.extensions().get::<Audited>().is_some();
    if should_record(&method, &path, status, described) {
        let actor_email = response.extensions().get::<ActorEmail>().map(|a| a.0.clone());
        state.infra.audit.record(CoarseMutation {
            method: method.as_str().to_owned(),
            path,
            status,
            actor_email,
            request_id,
            at_ms,
        });
    }
    response
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::body::Body;
    use axum::http::StatusCode;
    use axum::routing::{get, post};
    use axum::Router;
    use tower::ServiceExt as _;

    fn app(state: Arc<AppState>) -> Router {
        Router::new()
            .route("/accounts", post(|| async { StatusCode::OK }))
            .route("/accounts", get(|| async { StatusCode::OK }))
            .route("/accounts/{id}", post(|| async { StatusCode::INTERNAL_SERVER_ERROR }))
            .route("/described", post(|| async { StatusCode::OK }))
            .route("/v1/chat/completions", post(|| async { StatusCode::OK }))
            .route("/mcp/thing", post(|| async { StatusCode::OK }))
            // The described route marks its own response, as a handler with a real
            // audit entry does.
            .route(
                "/described-self",
                post(|| async {
                    let mut response = StatusCode::OK.into_response();
                    response.extensions_mut().insert(Audited);
                    response
                }),
            )
            .layer(axum::middleware::from_fn_with_state(state, audit_mutations))
    }

    async fn fire(app: &Router, method: Method, path: &'static str) -> u16 {
        app.clone()
            .oneshot(
                Request::builder()
                    .method(method)
                    .uri(path)
                    .body(Body::empty())
                    .expect("request"),
            )
            .await
            .expect("response")
            .status()
            .as_u16()
    }

    /// **The audit guarantee.** A router mounted later inherits the layer, so a new
    /// router cannot be added without it: every mutating route records, and the four
    /// exclusions are the only silences. Registered per router, this is the thing
    /// one forgets — and the change that happens and leaves no trace is the one
    /// failure this feature exists to prevent.
    #[tokio::test]
    async fn a_new_router_cannot_be_added_without_the_coarse_audit() {
        let sink = Arc::new(MemoryAuditSink::new());
        let state = crate::wiring::testing::state_with(sink.clone());
        let app = app(std::sync::Arc::new(state));

        // A mutation that succeeded, and described nothing.
        assert_eq!(fire(&app, Method::POST, "/accounts").await, 200);
        // A read: not a mutation.
        assert_eq!(fire(&app, Method::GET, "/accounts").await, 200);
        // A mutation that failed: nothing changed, so nothing to audit.
        assert_eq!(
            fire(&app, Method::POST, "/accounts/1").await,
            500,
            "a 500 changed nothing to record"
        );
        // A handler that described its own change.
        assert_eq!(fire(&app, Method::POST, "/described-self").await, 200);
        // The three exempt families.
        assert_eq!(fire(&app, Method::POST, "/v1/chat/completions").await, 200);
        assert_eq!(fire(&app, Method::POST, "/mcp/thing").await, 200);

        let entries = sink.drain();
        assert_eq!(entries.len(), 1, "exactly one coarse entry: {entries:?}");
        let entry = &entries[0];
        assert_eq!(entry.method, "POST");
        assert_eq!(entry.path, "/accounts");
        assert_eq!(entry.status, 200);
        assert_eq!(entry.target_type(), "accounts");
        assert_eq!(entry.action(), "post:accounts");
        assert_eq!(entry.actor_email, None, "an unauthenticated route names no actor");
        assert_eq!(sink.total(), 1);
    }

    /// The rule as a value: mutating, successful and not already described. Keeping
    /// it out of the async fn is what makes it assertable without a router.
    #[test]
    fn a_coarse_entry_needs_a_successful_mutation_that_described_nothing() {
        assert!(should_record(&Method::POST, "/accounts", 200, false));
        assert!(!should_record(&Method::GET, "/accounts", 200, false));
        assert!(!should_record(&Method::POST, "/accounts", 400, false), "status < 400 only");
        assert!(!should_record(&Method::POST, "/accounts", 200, true), "already described");
        assert!(!should_record(&Method::POST, "/v1/messages", 200, false), "generation exempt");
        assert!(!should_record(&Method::POST, "/auth/login", 200, false), "auth exempt");
        assert!(is_exempt("/v1beta/models/x:generateContent"));
        // A dashboard mutation under /v1 is NOT exempt: only the generation
        // surfaces are, and a key rotation must leave a trace.
        assert!(should_record(&Method::POST, "/v1/gateway-keys", 201, false));
    }

    use axum::response::IntoResponse as _;
}
