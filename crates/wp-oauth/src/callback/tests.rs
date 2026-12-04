//! The loopback callback server Codex signs in through.
//!
//! The assertions live in their own file so the code above stays inside the
//! three-hundred-line budget a module here is held to.
use super::*;
use crate::pending::{SignIn, SignInStatus};
use std::collections::BTreeMap;
use std::sync::Mutex;

/// A store that records what it was told.
#[derive(Default)]
struct Recorder {
    rows: Mutex<BTreeMap<String, SignIn>>,
}

impl SignInStore for Recorder {
    fn put<'a>(&'a self, sign_in: &'a SignIn) -> futures::future::BoxFuture<'a, Result<(), String>> {
        Box::pin(async move {
            self.rows
                .lock()
                .unwrap()
                .insert(sign_in.state.clone(), sign_in.clone());
            Ok(())
        })
    }

    fn claim<'a>(
        &'a self,
        state: &'a str,
        code: &'a str,
        now_ms: i64,
    ) -> futures::future::BoxFuture<'a, Option<SignIn>> {
        Box::pin(async move {
            let mut rows = self.rows.lock().unwrap();
            let row = rows.get_mut(state)?;
            if row.status != SignInStatus::Pending || row.is_expired(now_ms) {
                return None;
            }
            row.status = SignInStatus::Complete;
            row.code = Some(code.to_owned());
            Some(row.clone())
        })
    }

    fn fail<'a>(
        &'a self,
        state: &'a str,
        error: &'a str,
        _now_ms: i64,
    ) -> futures::future::BoxFuture<'a, bool> {
        Box::pin(async move {
            let mut rows = self.rows.lock().unwrap();
            let Some(row) = rows.get_mut(state) else {
                return false;
            };
            row.status = SignInStatus::Failed;
            row.error = Some(error.to_owned());
            true
        })
    }

    fn latest_for<'a>(
        &'a self,
        user_id: &'a str,
        _now_ms: i64,
    ) -> futures::future::BoxFuture<'a, Option<SignIn>> {
        Box::pin(async move {
            self.rows
                .lock()
                .unwrap()
                .values()
                .find(|row| row.user_id == user_id)
                .cloned()
        })
    }

    fn clear<'a>(&'a self, state: &'a str) -> futures::future::BoxFuture<'a, bool> {
        Box::pin(async move { self.rows.lock().unwrap().remove(state).is_some() })
    }
}

fn state_with(recorder: Arc<Recorder>, now: i64) -> CallbackState {
    CallbackState::with_clock(recorder, Arc::new(move || now))
}

async fn get_page(state: CallbackState, uri: &str) -> (u16, String) {
    use tower::ServiceExt;
    let response = router(state)
        .oneshot(
            axum::http::Request::builder()
                .uri(uri)
                .body(axum::body::Body::empty())
                .expect("request"),
        )
        .await
        .expect("router");
    let status = response.status().as_u16();
    let bytes = axum::body::to_bytes(response.into_body(), 64 * 1024)
        .await
        .expect("body");
    (status, String::from_utf8_lossy(&bytes).to_string())
}

/// The happy path: the code is captured against the state, and the page says so.
#[tokio::test]
async fn a_code_is_captured_against_its_state() {
    let recorder = Arc::new(Recorder::default());
    recorder
        .put(&SignIn::new("st-1", "user-1", "verifier-1", redirect_uri(DEFAULT_PORT), 1_000))
        .await
        .expect("put");
    let (status, body) = get_page(state_with(recorder.clone(), 2_000), "/auth/callback?code=the-code&state=st-1").await;
    assert_eq!(status, 200);
    assert!(body.contains("Signed in"));
    let rows = recorder.rows.lock().unwrap();
    let row = rows.get("st-1").expect("row");
    assert_eq!(row.status, SignInStatus::Complete);
    assert_eq!(row.code.as_deref(), Some("the-code"));
}

/// A second delivery of the same callback must not claim again: an authorization code is
/// single-use upstream, so a second exchange pays for nothing and fails.
#[tokio::test]
async fn a_replayed_callback_is_refused_and_keeps_the_first_code() {
    let recorder = Arc::new(Recorder::default());
    recorder
        .put(&SignIn::new("st-1", "user-1", "verifier-1", redirect_uri(DEFAULT_PORT), 1_000))
        .await
        .expect("put");
    let state = state_with(recorder.clone(), 2_000);
    let _ = get_page(state.clone(), "/auth/callback?code=first&state=st-1").await;
    let (status, body) = get_page(state, "/auth/callback?code=second&state=st-1").await;
    assert_eq!(status, 400);
    assert!(body.contains("no longer valid"));
    let rows = recorder.rows.lock().unwrap();
    assert_eq!(rows.get("st-1").expect("row").code.as_deref(), Some("first"));
}

/// An expired state is not claimable, even though the row is still there.
#[tokio::test]
async fn an_expired_state_is_not_claimed() {
    let recorder = Arc::new(Recorder::default());
    recorder
        .put(&SignIn::new("st-1", "user-1", "verifier-1", redirect_uri(DEFAULT_PORT), 1_000))
        .await
        .expect("put");
    let late = 1_000 + SIGN_IN_TTL_MS + 1;
    let (status, _) = get_page(state_with(recorder.clone(), late), "/auth/callback?code=c&state=st-1").await;
    assert_eq!(status, 400);
    assert_eq!(
        recorder.rows.lock().unwrap().get("st-1").expect("row").status,
        SignInStatus::Pending
    );
}

/// A provider refusal is recorded as a failure, and its text is escaped on the page.
#[tokio::test]
async fn a_provider_error_fails_the_sign_in_and_is_escaped() {
    let recorder = Arc::new(Recorder::default());
    recorder
        .put(&SignIn::new("st-1", "user-1", "verifier-1", redirect_uri(DEFAULT_PORT), 1_000))
        .await
        .expect("put");
    let (status, body) = get_page(
        state_with(recorder.clone(), 2_000),
        "/auth/callback?error=access_denied&error_description=%3Cscript%3Ealert(1)%3C%2Fscript%3E&state=st-1",
    )
    .await;
    assert_eq!(status, 400);
    assert!(!body.contains("<script>"), "the provider text was not escaped");
    assert!(body.contains("&lt;script&gt;"));
    assert_eq!(
        recorder.rows.lock().unwrap().get("st-1").expect("row").status,
        SignInStatus::Failed
    );
}

/// No state at all is refused before the store is touched: a callback with nothing to claim
/// against cannot be answered by making one up.
#[tokio::test]
async fn a_callback_without_a_state_touches_nothing() {
    let recorder = Arc::new(Recorder::default());
    let (status, body) = get_page(state_with(recorder.clone(), 2_000), "/auth/callback?code=c").await;
    assert_eq!(status, 400);
    assert!(body.contains("state"));
    assert!(recorder.rows.lock().unwrap().is_empty());
}

/// The redirect URI is built from the port, so a listener moved for a test cannot advertise
/// the wrong address.
#[test]
fn the_redirect_uri_is_built_from_the_port() {
    assert_eq!(redirect_uri(1455), "http://localhost:1455/auth/callback");
    assert_eq!(redirect_uri(1456), "http://localhost:1456/auth/callback");
    assert_eq!(callback_path(), "/auth/callback");
}

/// The health route must not carry state: it is what a compose healthcheck reads.
#[tokio::test]
async fn health_answers_without_touching_the_store() {
    let recorder = Arc::new(Recorder::default());
    let (status, body) = get_page(state_with(recorder, 2_000), "/health").await;
    assert_eq!(status, 200);
    assert!(body.contains("\"ok\":true"));
    assert!(body.contains("oauth"));
}
