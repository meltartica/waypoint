//! The gateway client: one session, one renewal, one retry.
//!
//! The TS CLI made a fresh `axios.create()` per command and never renewed, so a
//! session older than 24h produced a 401 on every command with no way back. Three
//! decisions come from the dashboard, each because it was a bug there:
//!
//! 1. **A credential check is not a renewal.** [`should_refresh`] excludes
//!    `/auth/login` and `/auth/register`: replaying a rejected login re-submits the
//!    same already-spent Cap token, so a wrong password was reported as a failed
//!    human check.
//! 2. **Renewal is single-flight**, or several commands in a script each post their own
//!    `/auth/refresh` and all but one is wasted.
//! 3. **Stored credentials are cleared only when renewal genuinely fails.**
//!
//! The socket layer is [`crate::http`]; this module never names `reqwest`.

use std::sync::{Arc, Mutex};

use anyhow::{anyhow, Result};
use serde::Deserialize;

use crate::config::{CredentialStore, Credentials, Secret};
use crate::http::{HttpRequest, HttpResponse, Session, SseStart, Transport};

/// Paths where a 401 means "these credentials are wrong", not "this session aged out".
pub const CREDENTIAL_PATHS: [&str; 2] = ["/auth/login", "/auth/register"];

/// True when `path` is a credential check rather than a session-bearing call. A suffix
/// match, not a substring one, so `/admin/login-attempts` is not mistaken for a login.
pub fn is_credential_check(path: &str) -> bool {
    CREDENTIAL_PATHS.iter().any(|p| path == *p || path.ends_with(p))
}

/// True when a 401 on `path` should be renewed and retried. The status is a parameter
/// rather than assumed, so a caller cannot renew on a 403 by forgetting the check.
pub fn should_refresh(status: u16, path: &str) -> bool {
    status == 401 && !is_credential_check(path)
}

#[derive(Deserialize)]
struct RefreshReply {
    data: Option<Session>,
    error: Option<RefreshError>,
}

#[derive(Deserialize)]
struct RefreshError {
    #[serde(default)]
    code: String,
    #[serde(default)]
    message: String,
}

#[derive(Clone)]
struct TokenState {
    access: Option<Secret>,
    refresh: Option<Secret>,
}

struct Inner {
    base_url: String,
    transport: Arc<dyn Transport>,
    store: Arc<dyn CredentialStore>,
    tokens: Mutex<TokenState>,
    renew: tokio::sync::Mutex<()>,
}

/// A gateway client with one stored session. Cheap to clone; the renewal state is
/// shared rather than copied, or single-flight becomes single-flight-per-copy.
#[derive(Clone)]
pub struct Client {
    inner: Arc<Inner>,
}

impl Client {
    /// Build a client, taking the session from `store`. A store that cannot be read is
    /// treated as empty: a corrupt config must not stop `waypoint status`.
    pub fn new(base_url: String, transport: Arc<dyn Transport>, store: Arc<dyn CredentialStore>) -> Self {
        let stored = store.load().unwrap_or_else(|_| Credentials::default());
        let tokens = TokenState { access: stored.access_token, refresh: stored.refresh_token };
        Client {
            inner: Arc::new(Inner {
                base_url,
                transport,
                store,
                tokens: Mutex::new(tokens),
                renew: tokio::sync::Mutex::new(()),
            }),
        }
    }

    /// The gateway this client talks to.
    pub fn base_url(&self) -> &str {
        &self.inner.base_url
    }

    /// True when a session is loaded, so a command can say "run login first" instead
    /// of reporting an opaque 401.
    pub fn has_session(&self) -> bool {
        self.access().is_some()
    }

    /// Store a freshly minted session, in memory and on disk.
    pub fn adopt_session(&self, session: &Session) -> Result<()> {        let refresh = Secret::new(&session.refresh_token);
        self.write_tokens(Some(Secret::new(&session.access_token)), Some(refresh.clone()));
        self.inner.store.save(&Credentials {
            api_url: self.inner.base_url.clone(),
            access_token: self.access(),
            refresh_token: Some(refresh),
        })
    }

    /// Forget the session, everywhere.
    pub fn clear_session(&self) -> Result<()> {
        self.write_tokens(None, None);
        self.inner.store.clear()
    }

    /// Send a request with the stored bearer, renewing once on a 401.
    pub async fn send(&self, request: HttpRequest) -> Result<HttpResponse> {
        let seen = self.access_key();
        let response = self.inner.transport.send(self.bearer(request.clone())).await?;
        if !should_refresh(response.status, &request.path) {
            return Ok(response);
        }
        self.renew_or_logout(seen.as_deref()).await?;
        // Exactly one retry: a second 401 is returned, not renewed again. A renewal
        // loop turns a broken session into an infinite script.
        self.inner.transport.send(self.bearer(request)).await
    }

    /// Open a streaming request with the stored bearer, renewing once on a 401.
    pub async fn stream(&self, request: HttpRequest) -> Result<SseStart> {
        let seen = self.access_key();
        let start = self.inner.transport.stream(self.bearer(request.clone())).await?;
        if !should_refresh(start.status, &request.path) {
            return Ok(start);
        }
        self.renew_or_logout(seen.as_deref()).await?;
        self.inner.transport.stream(self.bearer(request)).await
    }

    /// Renew, and sign out only when renewal itself failed.
    async fn renew_or_logout(&self, seen: Option<&str>) -> Result<()> {
        if let Err(err) = self.renew_once(seen).await {
            let _ = self.clear_session();
            return Err(err);
        }
        Ok(())
    }

    /// Post `/auth/refresh` at most once for a given token generation. The lock is what
    /// makes this single-flight: a task that waited re-reads the tokens and returns
    /// early when another already renewed, so N concurrent 401s cost one refresh.
    async fn renew_once(&self, seen: Option<&str>) -> Result<()> {
        let _guard = self.inner.renew.lock().await;
        if self.access_key().as_deref() != seen {
            return Ok(());
        }
        let refresh = self.inner.tokens.lock().expect("token mutex").refresh.clone();
        let Some(refresh) = refresh else {
            return Err(anyhow!("not signed in; run `waypoint login` first"));
        };

        let body = serde_json::json!({ "refreshToken": refresh.expose() });
        let response = self.inner.transport.send(HttpRequest::post("/auth/refresh").with_body(body)).await?;
        let reply: RefreshReply =
            serde_json::from_str(&response.body).unwrap_or(RefreshReply { data: None, error: None });
        match reply.data {
            Some(session) if response.is_success() => self.adopt_session(&session),
            _ => {
                let detail = reply
                    .error
                    .map(|e| if e.message.is_empty() { e.code } else { e.message })
                    .unwrap_or_else(|| format!("HTTP {}", response.status));
                Err(anyhow!("session renewal failed: {detail}"))
            }
        }
    }

    fn bearer(&self, request: HttpRequest) -> HttpRequest {
        request.with_bearer(self.access())
    }

    fn access(&self) -> Option<Secret> {
        self.inner.tokens.lock().expect("token mutex").access.clone()
    }

    /// The current bearer for a *comparison* only: `Secret` has no `Deref`.
    fn access_key(&self) -> Option<String> {
        self.access().map(|secret| secret.expose().to_owned())
    }

    fn write_tokens(&self, access: Option<Secret>, refresh: Option<Secret>) {
        *self.inner.tokens.lock().expect("token mutex") = TokenState { access, refresh };
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::config::MemoryStore;
    use crate::http::fake::FakeTransport;
    use std::sync::atomic::{AtomicUsize, Ordering};

    const OLD: &str = "old-access";
    const NEW: &str = "new-access";
    const URL: &str = "http://gw.test";

    fn unauthorized() -> HttpResponse {
        let body = r#"{"success":false,"error":{"code":"INVALID_TOKEN","message":"Token is invalid or expired"}}"#;
        HttpResponse { status: 401, body: body.to_owned() }
    }

    fn session(access: &str) -> HttpResponse {
        let body = format!(r#"{{"success":true,"data":{{"accessToken":"{access}","refreshToken":"r-{access}"}}}}"#);
        HttpResponse { status: 200, body }
    }

    /// A client already holding [`OLD`], over a scripted transport and a memory store.
    fn setup(
        handler: impl Fn(&HttpRequest) -> HttpResponse + Send + Sync + 'static,
    ) -> (Client, FakeTransport, Arc<MemoryStore>) {
        let credentials = Credentials {
            api_url: URL.to_owned(),
            access_token: Some(Secret::new(OLD)),
            refresh_token: Some(Secret::new("r-old-access")),
        };
        let store = Arc::new(MemoryStore::new());
        store.save(&credentials).expect("seed");
        let transport = FakeTransport::new(handler);
        let client = Client::new(URL.to_owned(), Arc::new(transport.clone()), store.clone());
        (client, transport, store)
    }

    /// A gateway that refreshes, then accepts the renewed bearer.
    fn renewing(renewals: Arc<AtomicUsize>) -> impl Fn(&HttpRequest) -> HttpResponse + Send + Sync {
        move |req: &HttpRequest| match req.path.as_str() {
            "/auth/refresh" => {
                renewals.fetch_add(1, Ordering::SeqCst);
                session(NEW)
            }
            _ if req.bearer.as_ref().map(Secret::expose) == Some(NEW) => {
                HttpResponse { status: 200, body: "{}".to_owned() }
            }
            _ => unauthorized(),
        }
    }

    /// The invariant the web client paid for: a rejected login is never renewed and
    /// never replayed. Both sides are asserted, so a guard that is too wide fails too.
    #[test]
    fn should_refresh_excludes_credential_checks() {
        for path in ["/auth/login", "/auth/register", "http://gw.test/auth/login", "/api/auth/login"] {
            assert!(!should_refresh(401, path), "{path} must not renew");
        }
        for path in ["/accounts", "/providers"] {
            assert!(should_refresh(401, path), "{path} must renew");
        }
        assert!(!should_refresh(200, "/accounts"));
        assert!(!should_refresh(403, "/accounts"));
        assert!(!is_credential_check("/admin/login-attempts"));
        assert!(!is_credential_check("/auth/login-history"));
    }

    /// A 401 is renewed once and the retry carries the NEW token; a retry with the old
    /// bearer would 401 again and read as "renewal does not work".
    #[tokio::test]
    async fn a_401_is_renewed_once_then_retried_with_the_new_token() {
        let renewals = Arc::new(AtomicUsize::new(0));
        let (client, transport, store) = setup(renewing(renewals.clone()));

        let response = client.send(HttpRequest::get("/accounts")).await.expect("send");

        assert_eq!(response.status, 200);
        assert_eq!(renewals.load(Ordering::SeqCst), 1, "one renewal");
        assert_eq!(store.snapshot().unwrap().access_token.unwrap().expose(), NEW);
        assert_eq!(
            transport.bearers(),
            vec![Some(OLD.to_owned()), None, Some(NEW.to_owned())],
            "the retry carries the renewed bearer; the renewal itself carries none"
        );
    }

    /// Single-flight: three concurrent 401s cost ONE refresh, not three.
    #[tokio::test]
    async fn concurrent_401s_share_one_renewal() {
        let renewals = Arc::new(AtomicUsize::new(0));
        let (client, _transport, _store) = setup(renewing(renewals.clone()));

        let (a, b, c) = tokio::join!(
            client.send(HttpRequest::get("/accounts")),
            client.send(HttpRequest::get("/providers")),
            client.send(HttpRequest::get("/health")),
        );

        assert!(a.is_ok() && b.is_ok() && c.is_ok(), "every caller retries successfully");
        assert_eq!(renewals.load(Ordering::SeqCst), 1, "single-flight renewal");
    }

    /// A second 401 on the retry is reported, not renewed again: retrying a renewal that
    /// just failed is how a script hangs instead of saying "sign in".
    #[tokio::test]
    async fn the_retry_is_not_renewed_again() {
        let renewals = Arc::new(AtomicUsize::new(0));
        let counter = renewals.clone();
        let (client, _transport, _store) = setup(move |req: &HttpRequest| {
            if req.path == "/auth/refresh" {
                counter.fetch_add(1, Ordering::SeqCst);
                session(NEW)
            } else {
                unauthorized()
            }
        });

        let response = client.send(HttpRequest::get("/accounts")).await.expect("send");

        assert_eq!(response.status, 401, "the caller sees the second 401");
        assert_eq!(renewals.load(Ordering::SeqCst), 1, "one renewal, not a loop");
    }

    /// Clearing is the logout, and it happens only when the refresh token is refused.
    #[tokio::test]
    async fn stored_credentials_are_cleared_only_when_renewal_fails() {
        let (client, _transport, store) = setup(|req: &HttpRequest| {
            if req.path == "/auth/refresh" {
                HttpResponse {
                    status: 401,
                    body: r#"{"success":false,"error":{"code":"REFRESH_TOKEN_INVALID","message":"Your session has expired. Sign in again."}}"#
                        .to_owned(),
                }
            } else {
                unauthorized()
            }
        });

        let error = client.send(HttpRequest::get("/accounts")).await.expect_err("must fail");

        assert!(format!("{error}").contains("Sign in again"), "{error}");
        assert!(store.snapshot().is_none(), "the dead session is cleared from disk");
        assert!(!client.has_session());
    }
}