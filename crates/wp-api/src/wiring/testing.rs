//! Fixtures for the crate's own tests.
//!
//! **Nothing here connects to anything.** The pool is built lazily (`wp_db::build`
//! never opens a socket), the seams are stubs that answer from memory, and the token
//! helper signs with the same secret the state verifies with. That is what makes
//! `cargo test -p wp-api` need no Postgres, no network and no Docker, which is a hard
//! rule for this repository.
//!
//! ## Why a whole `AppState` and not a mock per field
//!
//! The middleware tests drive a real `Router` with `oneshot`, so what they need is the
//! same type production builds. A struct with forty fields looks heavy to construct in
//! one place and is then cheap everywhere else — and the alternative (a mock per test)
//! would let a test pass against a state that could never be constructed in `main`.

use std::collections::HashMap;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use futures::future::BoxFuture;
use sqlx::PgPool;

use wp_adapters::router::NullObserver;
use wp_adapters::{Registry, Router};
use wp_admin::health::BenchTable;
use wp_admin::settings::Snapshot;
use wp_auth::session::{SessionSnapshot, SessionStore};
use wp_auth::{CaptchaOutcome, CaptchaVerifier, JwtSecret, SessionCache};
use wp_db::queries::gateway_key::ResolvedKey;
use wp_db::queries::permissions::RoleGrant;

use crate::middleware::admission::Admission;
use crate::middleware::audit::{AuditSink, LogAuditSink};
use crate::middleware::protocol_auth::{AllowAll, GrantSource, KeyPolicy, KeySource};
use crate::startup::Config;
use crate::state::{
    AdminState, AppState, AuthState, FeatureState, InfraState, ProviderState,
};
use crate::wiring::chat_executor::RouterChatExecutor;
use crate::wiring::mcp_http::ReqwestTransportClient;
use crate::wiring::routing::PgAccountPool;
use crate::wiring::search_http::SearchHttpClient;
use crate::wiring::setting_store::PgSettingStore;
use crate::wiring::tool_runner::GatewayToolRunner;
use crate::wiring::webhook_http::WebhookClient;

/// A pool that is never connected.
///
/// `wp_db::build` uses `connect_lazy_with`, so this allocates and parses the URL and
/// opens nothing. A test that awaited a query would fail — and none does.
pub(crate) fn lazy_pool() -> PgPool {
    // Every personal-surface coverage fire reaches a missing database and waits for
    // the production acquire timeout (5 s each). Offline tests must fail in
    // milliseconds; the connection still never succeeds.
    let settings = wp_db::PoolSettings {
        acquire_timeout: Duration::from_millis(50),
        ..wp_db::PoolSettings::default()
    };
    wp_db::build("postgres://waypoint@127.0.0.1:1/waypoint", &settings)
        .expect("a parseable URL builds a lazy pool")
}

/// A session store that answers from memory.
///
/// `lookups()` is the counter the revocation test asserts on: the only way it can be
/// non-zero on a protocol surface is a revocation check inside verification.
pub(crate) struct SessionStoreStub {
    rows: Mutex<HashMap<String, SessionSnapshot>>,
    lookups: AtomicU64,
}

impl SessionStoreStub {
    /// One live session belonging to `user-1`.
    pub fn healthy() -> Arc<Self> {
        Self::with(vec![SessionSnapshot {
            id: "session-1".to_owned(),
            user_id: "user-1".to_owned(),
            revoked: false,
            last_used_at_ms: None,
        }])
    }

    /// The same session, revoked.
    pub fn revoked(session_id: &str) -> Arc<Self> {
        Self::with(vec![SessionSnapshot {
            id: session_id.to_owned(),
            user_id: "user-1".to_owned(),
            revoked: true,
            last_used_at_ms: None,
        }])
    }

    /// One store holding exactly `rows`.
    pub fn with(rows: Vec<SessionSnapshot>) -> Arc<Self> {
        let map = rows.into_iter().map(|row| (row.id.clone(), row)).collect();
        Arc::new(Self { rows: Mutex::new(map), lookups: AtomicU64::new(0) })
    }

    /// How many times the store was read, which is the round-trip count a test uses.
    pub fn lookups(&self) -> u64 {
        self.lookups.load(Ordering::SeqCst)
    }
}

impl SessionStore for SessionStoreStub {
    fn find<'a>(&'a self, session_id: &'a str) -> BoxFuture<'a, Option<SessionSnapshot>> {
        Box::pin(async move {
            self.lookups.fetch_add(1, Ordering::SeqCst);
            self.rows.lock().ok()?.get(session_id).cloned()
        })
    }

    fn touch<'a>(&'a self, _session_id: &'a str, _at_ms: i64) -> BoxFuture<'a, ()> {
        Box::pin(async {})
    }
}

/// The role a fixture user holds: `operator`'s two most interesting grants.
#[derive(Debug, Default, Clone, Copy)]
pub(crate) struct GrantStub;

impl GrantSource for GrantStub {
    fn grants<'a>(&'a self, _user_id: &'a str) -> BoxFuture<'a, Option<RoleGrant>> {
        Box::pin(async move {
            Some(RoleGrant {
                role: "operator".into(),
                permissions: vec!["mcp.invoke".into(), "usage.view".into()],
                tenant_id: None,
            })
        })
    }
}

/// No key resolves, which is the state a fixture with no key needs.
#[derive(Debug, Default, Clone, Copy)]
pub(crate) struct NoKeys;

impl KeySource for NoKeys {
    fn resolve<'a>(&'a self, _digest: &'a str) -> BoxFuture<'a, Option<ResolvedKey>> {
        Box::pin(async { None })
    }
}

/// A captcha that never answers `Ok`, which is the fail-closed default.
#[derive(Debug, Default, Clone, Copy)]
struct NoCaptcha;

impl CaptchaVerifier for NoCaptcha {
    fn verify<'a>(&'a self, _token: &'a str) -> BoxFuture<'a, CaptchaOutcome> {
        Box::pin(async { CaptchaOutcome::Unavailable })
    }
}

/// The signing key a fixture uses. Long enough to pass `JwtSecret::from_secret`, and
/// deliberately not a published placeholder.
pub(crate) const TEST_SECRET: &str = "wp-api-test-secret-0123456789abcdef0123456789";

/// Build a complete state with no database and no network.
pub(crate) fn state() -> AppState {
    state_with(Arc::new(LogAuditSink))
}

/// The same state, with a specific audit sink.
pub(crate) fn state_with(audit: Arc<dyn AuditSink>) -> AppState {
    let pool = lazy_pool();
    let config = Config::for_tests();
    let registry = Arc::new(Registry::build(wp_adapters::registry::Env::new(Arc::new(
        UnusedTransport,
    ))));
    let router = Arc::new(Router::from_registry(&registry));
    let settings_env: Arc<dyn wp_admin::settings::Env + Send + Sync> = Arc::new(crate::wiring::env::ProcessEnv);
    let settings = Arc::new(std::sync::RwLock::new(Snapshot::seeded(settings_env.as_ref())));
    let benches = Arc::new(Mutex::new(BenchTable::new()));
    let observer: Arc<dyn wp_adapters::RouteObserver> = Arc::new(NullObserver);
    let pool_source: Arc<dyn crate::wiring::routing::AccountPool> =
        Arc::new(PgAccountPool::new(pool.clone()));
    // The executor runs on the same router the route resolved against. It used to be given
    // a fresh empty one, which nothing noticed while no test went through the agent loop;
    // the moment a tool-using turn exists, an empty router makes every round fail.
    let chat = Arc::new(RouterChatExecutor::new(
        router.clone(),
        pool_source.clone(),
        observer.clone(),
        benches.clone(),
    ));
    let sandbox = crate::wiring::sandbox_http::client(None);
    let search = Arc::new(SearchHttpClient::from_timeout_setting(None));
    let limits: Arc<dyn crate::middleware::admission::Limits> =
        Arc::new(SnapshotLimits { settings: settings.clone() });
    let admission = Arc::new(Admission::new(limits));

    AppState {
        auth: auth_state(&pool),
        providers: ProviderState {
            transport: registry.env().http.clone(),
            oauth: registry.env().oauth.clone(),
            tokens: registry.env().tokens.clone(),
            clock: registry.env().clock.clone(),
            registry,
            router,
            observer,
            pool: pool_source.clone(),
            catalog_cache: Arc::new(crate::wiring::catalog_cache::CatalogCache::new(
                config.catalog_ttl_ms,
            )),
        },
        features: FeatureState {
            chat,
            tools: Arc::new(GatewayToolRunner::without_servers(sandbox.clone(), search.clone())),

            sandbox,
            search,
            webhooks: Arc::new(WebhookClient::new()),
            mcp_http: Arc::new(reqwest_client()),
            spawner: Arc::new(wp_features::mcp::process::TokioSpawner),
        },
        admin: AdminState {
            settings,
            settings_env,
            setting_store: Arc::new(Mutex::new(PgSettingStore::new(pool.clone()))),
            spend: Arc::new(crate::wiring::spend_source::SpendReader::new(pool.clone())),
            budgets: Arc::new(crate::wiring::budget::BudgetService::new(
                Arc::new(crate::wiring::budget::NoBudgets),
                Arc::new(crate::wiring::spend_source::SpendReader::new(pool.clone())),
            )),
            prices: Arc::new(crate::wiring::price_cache::PriceCache::seeded(Vec::new())),
            quota: Arc::new(crate::wiring::quota_reader::HttpQuotaReader::new()),
            rows: Arc::new(crate::wiring::row_sink::PgRowSink::new(pool.clone())),
            row_queue: None,
            catalog: Arc::new(crate::wiring::catalog_source::HttpCatalogSource::new()),
            clock: crate::wiring::clock::admin_clock(),
            benches,
        },
        infra: InfraState {
            pool,
            config: Arc::new(config),
            started: Instant::now(),
            started_ms: 1_700_000_000_000,
            admission,
            audit,
        },
    }
}

/// The auth half of a fixture.
///
/// The row stores are real and point at a lazy pool, because a handler that reaches one must
/// fail the way production fails instead of answering a plausible fixture. The three stubs
/// are the deliberate ones: no key resolves, captcha never passes (fail-closed), and the key
/// policy allows everything so a test does not have to mint a policy to reach a handler.
fn auth_state(pool: &PgPool) -> AuthState {
    let key_policy: Arc<dyn KeyPolicy> = Arc::new(AllowAll);
    AuthState {
        session_store: SessionStoreStub::healthy(),
        account_store: Arc::new(crate::wiring::account_store::PgAccountStore::new(pool.clone())),
        session_cache: Arc::new(SessionCache::new()),
        secret: Arc::new(JwtSecret::from_secret(TEST_SECRET).expect("a usable test secret")),
        captcha: Arc::new(NoCaptcha),
        captcha_config: None,
        oidc_transport: Arc::new(crate::wiring::oidc::ReqwestOidcTransport::new()),
        oidc_state: Arc::new(crate::wiring::oidc::PgOidcStateStore::new(pool.clone())),
        tickets: Arc::new(crate::wiring::sso::PgTicketStore::new(pool.clone())),
        oidc_sweeper: Arc::new(crate::wiring::oidc::PgOidcSweeper::new(pool.clone())),
        oidc_config: None,
        keys: Arc::new(NoKeys),
        grants: Arc::new(GrantStub),
        key_policy,
    }
}

fn reqwest_client() -> ReqwestTransportClient {
    crate::wiring::mcp_http::client()
}

/// A transport that fails loudly: constructing the registry must not touch the network.
struct UnusedTransport;

impl wp_adapters::Transport for UnusedTransport {
    fn send(
        &self,
        _request: wp_adapters::HttpRequest,
    ) -> wp_adapters::BoxFuture<'static, Result<wp_adapters::HttpResponse, wp_adapters::TransportError>>
    {
        Box::pin(async { Err(wp_adapters::TransportError::Other("no network in a test".into())) })
    }
}

/// Limits backed by a snapshot, for fixtures.
struct SnapshotLimits {
    settings: Arc<std::sync::RwLock<Snapshot>>,
}

impl crate::middleware::admission::Limits for SnapshotLimits {
    fn max_inflight(&self) -> u32 {
        self.settings.read().map(|s| s.max_inflight()).unwrap_or(256)
    }

    fn max_body_bytes(&self) -> u64 {
        let mb = self
            .settings
            .read()
            .ok()
            .and_then(|s| s.number("gateway.maxBodyMb"))
            .unwrap_or(25.0);
        (mb * 1024.0 * 1024.0) as u64
    }
}

/// Sign an access token with the state's own secret, so verification is real.
pub(crate) fn access_token(
    state: &AppState,
    user_id: &str,
    session_id: Option<&str>,
    ttl_seconds: i64,
) -> String {
    let now = state.now_ms().div_euclid(1000);
    let claims = wp_auth::claims::Claims {
        user_id: user_id.to_owned(),
        session_id: session_id.map(str::to_owned),
        issued_at: now,
        expires_at: now + ttl_seconds,
    };
    let payload = wp_auth::claims::AccessClaims::new(claims)
        .to_json()
        .expect("claims serialize");
    wp_auth::jwt::sign(&state.auth.secret, &payload)
}


