//! Test fixtures for the public surfaces: a recording row sink, a router that carries stub
//! seams, and the request builders.
//!
//! ## Why a recording adapter rather than a mock transport
//!
//! The invariants these tests prove are about **which call path ran** and **what reached the
//! usage row**, not about an HTTP body. A `Transport` fake would make a test assert on a
//! provider's JSON shape; the adapter in [`adapter`] asserts on the two facts that matter:
//! `chat()` was called zero times on a streamed request, and exactly one row was written.
//!
//! ## Offline by construction
//!
//! No socket, no pool, no Docker: the state comes from `crate::wiring::testing`, the adapter is
//! this module's, and the seams are stubs. Every test drives the **real router** through
//! `oneshot`, which is the only way to prove a route rather than a handler.

use std::sync::{Arc, Mutex};

use axum::body::Body;
use axum::extract::Request;
use axum::http::{HeaderMap, StatusCode};
use axum::Router;
use futures::future::BoxFuture;
use serde_json::{json, Value};
use tower::ServiceExt as _;

use wp_admin::reqlog::RowSink;
use wp_db::queries::request_log::NewRequest;

use crate::state::AppState;

use super::seams::{Seams, Sessions};

pub mod adapter;
pub mod person;

pub use adapter::{account, Pool, RecordingAdapter};
pub use person::StubPerson;

/// The credential every protocol test presents: a real dashboard JWT signed with the fixture's
/// own secret, so verification — and with it the revocation check — really runs.
pub fn bearer(state: &AppState) -> String {
    crate::wiring::testing::access_token(state, "user-1", Some("session-1"), 3600)
}

/// One recorded usage row, reduced to the columns the invariants assert on.
#[derive(Debug, Clone, PartialEq)]
pub struct Recorded {
    /// `requests.outcome`.
    pub outcome: Option<String>,
    /// `requests.status_code`.
    pub status_code: Option<u16>,
    /// `requests.ttft_ms` — NULL for a buffered turn, stamped for a real stream.
    pub ttft_ms: Option<u32>,
    /// `requests.stream_requested`.
    pub stream_requested: Option<bool>,
    /// Who was billed.
    pub user_id: String,
    /// Anything stored as the failure text.
    pub error: Option<String>,
    /// The input tokens the row kept after the zeroing rules.
    pub input_tokens: u32,
    /// `requests.upstream_attempts`: accounts tried, and rounds in a tool-using turn.
    pub upstream_attempts: Option<u32>,
    /// `requests.cost` in USD, from the shared price snapshot.
    pub cost: f64,
    /// `requests.unpriced`: no catalog price matched.
    pub unpriced: bool,
}

/// A row sink that keeps what it was given.
#[derive(Debug, Default)]
pub struct Rows {
    rows: Mutex<Vec<Recorded>>,
}

impl Rows {
    /// Every row written so far.
    pub fn recorded(&self) -> Vec<Recorded> {
        self.rows.lock().map(|rows| rows.clone()).unwrap_or_default()
    }

    /// How many rows were written. The streamed-request invariant is `== 1`.
    pub fn count(&self) -> usize {
        self.rows.lock().map(|rows| rows.len()).unwrap_or(0)
    }
}

impl RowSink for Rows {
    fn insert(&self, row: NewRequest<'_>) -> BoxFuture<'_, Result<String, wp_admin::Error>> {
        // Copied out of the borrowed row BEFORE the future exists: the trait ties the returned
        // future to `&self` only, so a `NewRequest<'a>` captured inside it would escape.
        let recorded = Recorded {
            outcome: row.outcome.map(str::to_owned),
            status_code: row.status_code,
            ttft_ms: row.ttft_ms,
            stream_requested: row.stream_requested,
            user_id: row.user_id.to_owned(),
            error: row.error.map(str::to_owned),
            input_tokens: row.input_tokens,
            upstream_attempts: row.upstream_attempts,
            cost: row.cost,
            unpriced: row.unpriced,
        };
        Box::pin(async move {
            let id = {
                let mut rows = self.rows.lock().expect("a poisoned row sink still holds rows");
                rows.push(recorded);
                rows.len()
            };
            Ok(format!("row-{id}"))
        })
    }
}

/// Stub seams carrying a specific person context.
pub fn seams_with_person(person: Arc<StubPerson>) -> Arc<Seams> {
    let empty = super::seams::pg::stub::seams();
    Arc::new(Seams {
        users: empty.users.clone(),
        sessions: empty.sessions.clone() as Arc<dyn Sessions>,
        keys: empty.keys.clone(),
        configs: empty.configs.clone(),
        settings: empty.settings.clone(),
        people: person,
    })
}

/// A `system_settings` seam that answers from memory.
///
/// The listing surfaces read two blobs that are deliberately not registry settings
/// (`model.aliases`, `legal.documents`), and the key they read them under is a string both
/// sides must spell the same way. A route test with this seam is the only thing that proves
/// the handler reads the key the writer writes.
pub struct StubSettings {
    rows: std::collections::BTreeMap<String, Value>,
}

impl StubSettings {
    /// The seam holding exactly `pairs`.
    pub fn with(pairs: Vec<(&str, Value)>) -> Arc<Self> {
        Arc::new(Self {
            rows: pairs
                .into_iter()
                .map(|(key, value)| (key.to_owned(), value))
                .collect(),
        })
    }
}

impl super::seams::Settings for StubSettings {
    fn rows(&self) -> BoxFuture<'_, Option<std::collections::BTreeMap<String, Value>>> {
        Box::pin(async { Some(self.rows.clone()) })
    }

    fn write(&self, _pairs: Vec<(String, Value)>) -> BoxFuture<'_, bool> {
        Box::pin(async { true })
    }
}

/// Stub seams carrying specific stored settings blobs.
pub fn seams_with_settings(pairs: Vec<(&str, Value)>) -> Arc<Seams> {
    let empty = super::seams::pg::stub::seams();
    Arc::new(Seams {
        users: empty.users.clone(),
        sessions: empty.sessions.clone() as Arc<dyn Sessions>,
        keys: empty.keys.clone(),
        configs: empty.configs.clone(),
        settings: StubSettings::with(pairs),
        people: empty.people.clone(),
    })
}

/// Stub seams with no person context.
pub fn seams() -> Arc<Seams> {
    seams_with_person(StubPerson::empty())
}

/// The state a protocol test drives: a recording router, a one-account pool, a row sink.
pub fn state_with(adapter: Arc<RecordingAdapter>, rows: Arc<Rows>, model: &str) -> AppState {
    use std::collections::HashMap;
    use wp_adapters::{Adapter, Router as ProviderRouter};
    use wp_types::ProviderName;

    let mut state = crate::wiring::testing::state();
    let mut adapters: HashMap<ProviderName, Arc<dyn Adapter>> = HashMap::new();
    adapters.insert(ProviderName::Openai, adapter);
    state.providers.router =
        Arc::new(ProviderRouter::new(adapters, Arc::new(wp_adapters::SystemClock)));
    state.providers.pool = Arc::new(Pool(vec![account(model)]));
    state.admin.rows = rows as Arc<dyn RowSink + Send + Sync>;
    state
}

/// The assembled public router, with `seams` on every request.
pub fn app(state: Arc<AppState>, seams: Arc<Seams>) -> Router {
    let base = crate::routes::router(state);
    base.layer(axum::middleware::from_fn(
        move |mut request: Request, next: axum::middleware::Next| {
            let seams = seams.clone();
            async move {
                // Insert-if-absent, so a test that has already put its own seams on the request
                // keeps them — the same contract the production path uses.
                if request.extensions().get::<Arc<Seams>>().is_none() {
                    request.extensions_mut().insert(seams);
                }
                next.run(request).await
            }
        },
    ))
}

/// A JSON POST with an optional bearer credential.
pub fn post(path: &str, body: &Value, bearer: Option<&str>) -> Request {
    let mut builder = Request::builder()
        .method(axum::http::Method::POST)
        .uri(path)
        .header(axum::http::header::CONTENT_TYPE, "application/json");
    if let Some(token) = bearer {
        builder = builder.header(axum::http::header::AUTHORIZATION, format!("Bearer {token}"));
    }
    builder
        .body(Body::from(body.to_string()))
        .expect("a valid request")
}

/// A request with a bearer credential and no body.
pub fn get(path: &str, bearer: Option<&str>) -> Request {
    let mut builder = Request::builder().method(axum::http::Method::GET).uri(path);
    if let Some(token) = bearer {
        builder = builder.header(axum::http::header::AUTHORIZATION, format!("Bearer {token}"));
    }
    builder.body(Body::empty()).expect("a valid request")
}

/// What one request answered.
pub struct Answered {
    /// The status.
    pub status: StatusCode,
    /// The response headers.
    pub headers: HeaderMap,
    /// The body, as text.
    pub body: String,
}

impl Answered {
    /// The body parsed as JSON.
    pub fn json(&self) -> Value {
        serde_json::from_str(&self.body).unwrap_or(Value::Null)
    }
}

/// Drive one request through the app.
pub async fn send(app: &Router, request: Request) -> Answered {
    let response = app.clone().oneshot(request).await.expect("a response");
    let status = response.status();
    let headers = response.headers().clone();
    let bytes = axum::body::to_bytes(response.into_body(), 1024 * 1024)
        .await
        .expect("a readable body");
    Answered {
        status,
        headers,
        body: String::from_utf8_lossy(&bytes).into_owned(),
    }
}

/// The JSON a chat request body carries at minimum.
pub fn chat_body(model: &str, stream: bool) -> Value {
    json!({
        "model": model,
        "messages": [{ "role": "user", "content": "hello" }],
        "stream": stream,
    })
}
