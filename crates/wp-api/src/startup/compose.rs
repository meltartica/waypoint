//! The production composition: one function from a config and a pool to a state.
//!
//! Split from `startup.rs` at the 300-line budget, along the seam that actually
//! exists: that file owns the **order** (four hooks, one test), and this one owns
//! **what each seam is wired to**. Nothing here decides policy — every line names a
//! concrete implementation of a trait the nine lower crates declared.
//!
//! ## Why it is four builders and not one literal
//!
//! `AppState` has five groups, and a single 100-line struct literal said nothing about
//! which collaborator belongs to which: `benches` appears in two groups, `sandbox` in
//! the tool runner and beside it, and the account pool in three. [`Wire`] is the set of
//! collaborators that more than one group needs, built once; each `auth`/`providers`/
//! `features`/`admin`/`infra` builder then takes what its group owns. A field added to
//! one group is now a one-line change in one function, which is the property the split
//! was for.

use std::sync::{Arc, Mutex};
use std::time::Instant;

use sqlx::PgPool;
use wp_admin::settings::{Env, Snapshot};
use wp_adapters::{Registry, Router};
use wp_features::sandbox::{ReqwestSandboxHttp, SandboxClient};

use crate::middleware::admission::Admission;
use crate::middleware::audit::LogAuditSink;
use crate::state::{AdminState, AppState, AuthState, FeatureState, InfraState, ProviderState};
use crate::wiring;
use crate::wiring::routing::AccountPool;

use super::Config;

/// Compose the production state from a config and a pool.
///
/// One function so `main` stays eight lines and a test can build the same graph with a
/// lazy pool. Every seam here is the production implementation; the fixture in
/// [`crate::wiring::testing`] substitutes, and the two are deliberately separate so a
/// test cannot pass against a state `main` could never build.
pub fn compose(config: Arc<Config>, pool: PgPool) -> Result<AppState, String> {
    let wire = Wire::build(&config, &pool)?;
    let started_ms = chrono::Local::now().timestamp_millis();
    Ok(AppState {
        auth: wire.auth(&pool),
        providers: wire.providers(),
        features: wire.features(&pool),
        admin: wire.admin(&pool),
        infra: InfraState {
            pool,
            config,
            started: Instant::now(),
            started_ms,
            admission: Arc::new(Admission::new(wire.limits.clone())),
            audit: Arc::new(LogAuditSink),
        },
    })
}

/// The collaborators more than one group of the state needs.
struct Wire {
    secret: wp_auth::JwtSecret,
    registry: Arc<Registry>,
    router: Arc<Router>,
    settings: Arc<std::sync::RwLock<Snapshot>>,
    settings_env: Arc<dyn Env + Send + Sync>,
    benches: Arc<Mutex<wp_admin::health::BenchTable>>,
    spend: Arc<dyn wp_admin::budgets::check::SpendSource + Send + Sync>,
    budgets: Arc<wiring::budget::BudgetService>,
    prices: Arc<wiring::price_cache::PriceCache>,
    account_pool: Arc<dyn AccountPool>,
    catalog_cache: Arc<wiring::catalog_cache::CatalogCache>,
    search_config: wp_features::search::SearchConfig,
    search: Arc<wiring::search_http::SearchHttpClient>,
    sandbox: Arc<SandboxClient<ReqwestSandboxHttp>>,
    observer: Arc<dyn wp_adapters::RouteObserver>,
    limits: Arc<dyn crate::middleware::admission::Limits>,
    captcha: Arc<dyn wp_auth::captcha::CaptchaVerifier>,
    captcha_config: Option<wp_auth::captcha::CaptchaConfig>,
    oidc_config: Option<wp_auth::oidc::OidcConfig>,
}

impl Wire {
    /// Build every shared collaborator, or say which environment fact is missing.
    fn build(config: &Arc<Config>, pool: &PgPool) -> Result<Self, String> {
        let secret = wp_auth::JwtSecret::from_env().map_err(|err| err.message())?;
        let registry = Arc::new(Registry::build(wp_adapters::registry::Env::production()));
        let router = Arc::new(Router::from_registry(&registry));
        let settings_env: Arc<dyn Env + Send + Sync> = Arc::new(wiring::env::ProcessEnv);
        let settings = Arc::new(std::sync::RwLock::new(Snapshot::seeded(settings_env.as_ref())));
        let benches = Arc::new(Mutex::new(wp_admin::health::BenchTable::new()));
        let search_config = wp_features::search::SearchConfig {
            searxng_url: Some(config.searxng_url.clone()),
            firecrawl_key: config.firecrawl_api_key.clone(),
            timeout_ms: wp_features::search::DEFAULT_TIMEOUT_MS,
            max_results: wp_features::search::DEFAULT_MAX_RESULTS,
        };
        let search = Arc::new(wiring::search_http::SearchHttpClient::from_timeout_setting(
            settings.read().ok().and_then(|s| s.number("webSearch.timeoutMs")),
        ));
        let quarantine = chrono::Duration::milliseconds(
            settings
                .read()
                .ok()
                .and_then(|s| s.millis("accounts.quarantineMs"))
                .unwrap_or(120_000.0) as i64,
        );
        let observer: Arc<dyn wp_adapters::RouteObserver> =
            Arc::new(wiring::observer::BenchObserver::new(
                benches.clone(),
                quarantine,
                Arc::new(|| chrono::Local::now().naive_local()),
            ));
        let limits: Arc<dyn crate::middleware::admission::Limits> =
            Arc::new(StateLimits { settings: settings.clone() });
        let (captcha_config, captcha) = wiring::captcha::from_env();
        let oidc_config = wp_auth::oidc::config_from_lookup(|name| std::env::var(name).ok());
        let spend: Arc<dyn wp_admin::budgets::check::SpendSource + Send + Sync> =
            Arc::new(wiring::spend_source::SpendReader::new(pool.clone()));
        let budgets = Arc::new(wiring::budget::BudgetService::new(
            Arc::new(wiring::budget::PgBudgetReader::new(pool.clone())),
            spend.clone(),
        ));
        Ok(Self {
            secret,
            registry,
            router,
            settings,
            settings_env,
            benches,
            spend,
            budgets,
            prices: Arc::new(wiring::price_cache::PriceCache::from_pool(pool.clone())),
            account_pool: Arc::new(wiring::routing::PgAccountPool::new(pool.clone())),
            catalog_cache: Arc::new(wiring::catalog_cache::CatalogCache::new(
                config.catalog_ttl_ms,
            )),
            search_config,
            search,
            sandbox: wiring::sandbox_http::client(config.python_sandbox_url.clone()),
            observer,
            limits,
            captcha,
            captcha_config,
            oidc_config,
        })
    }

    /// Login, sessions, keys and the two SSO stores.
    fn auth(&self, pool: &PgPool) -> AuthState {
        AuthState {
            session_store: Arc::new(wiring::session_store::PgSessionStore::new(pool.clone())),
            account_store: Arc::new(wiring::account_store::PgAccountStore::new(pool.clone())),
            session_cache: Arc::new(wp_auth::SessionCache::new()),
            secret: Arc::new(self.secret.clone()),
            captcha: self.captcha.clone(),
            captcha_config: self.captcha_config.clone(),
            oidc_transport: Arc::new(wiring::oidc::ReqwestOidcTransport::new()),
            oidc_state: Arc::new(wiring::oidc::PgOidcStateStore::new(pool.clone())),
            tickets: Arc::new(wiring::sso::PgTicketStore::new(pool.clone())),
            oidc_sweeper: Arc::new(wiring::oidc::PgOidcSweeper::new(pool.clone())),
            oidc_config: self.oidc_config.clone(),
            keys: Arc::new(wiring::key_store::PgKeySource::new(pool.clone())),
            grants: Arc::new(wiring::key_store::PgGrantSource::new(pool.clone())),
            key_policy: Arc::new(wiring::key_policy::DefaultKeyPolicy::new(
                self.budgets.clone(),
                Arc::new(wiring::key_policy::RateWindows::new()),
            )),
        }
    }

    /// The provider registry, the router and what the router learns from.
    fn providers(&self) -> ProviderState {
        ProviderState {
            transport: self.registry.env().http.clone(),
            oauth: self.registry.env().oauth.clone(),
            tokens: self.registry.env().tokens.clone(),
            clock: self.registry.env().clock.clone(),
            registry: self.registry.clone(),
            router: self.router.clone(),
            observer: self.observer.clone(),
            pool: self.account_pool.clone(),
            catalog_cache: self.catalog_cache.clone(),
        }
    }

    /// Everything a generation can call: the loop, its tools, and the two caches.
    fn features(&self, pool: &PgPool) -> FeatureState {
        FeatureState {
            chat: Arc::new(wiring::chat_executor::RouterChatExecutor::new(
                self.router.clone(),
                self.account_pool.clone(),
                self.observer.clone(),
                self.benches.clone(),
            )),
            tools: Arc::new(wiring::tool_runner::GatewayToolRunner::new(
                self.sandbox.clone(),
                self.search.clone(),
                self.search_config.clone(),
                Arc::new(wiring::mcp_servers::PgMcpServers::new(pool.clone())),
                reqwest::Client::new(),
            )),
            sandbox: self.sandbox.clone(),
            search: self.search.clone(),
            webhooks: Arc::new(wiring::webhook_http::WebhookClient::new()),
            mcp_http: Arc::new(wiring::mcp_http::client()),
            spawner: Arc::new(wp_features::mcp::process::TokioSpawner),
        }
    }

    /// The dashboard's own readers: settings, spend, rows, catalogue.
    fn admin(&self, pool: &PgPool) -> AdminState {
        let sink = Arc::new(wiring::row_sink::PgRowSink::new(pool.clone()));
        let row_queue = wiring::row_queue::RowQueue::start(sink.clone());
        AdminState {
            settings: self.settings.clone(),
            settings_env: self.settings_env.clone(),
            setting_store: Arc::new(Mutex::new(wiring::setting_store::PgSettingStore::new(
                pool.clone(),
            ))),
            spend: self.spend.clone(),
            budgets: self.budgets.clone(),
            prices: self.prices.clone(),
            quota: Arc::new(wiring::quota_reader::HttpQuotaReader::new()),
            rows: sink,
            row_queue: Some(row_queue),
            catalog: Arc::new(wiring::catalog_source::HttpCatalogSource::new()),
            clock: wiring::clock::admin_clock(),
            benches: self.benches.clone(),
        }
    }
}

/// Limits over the live settings snapshot.
struct StateLimits {
    settings: Arc<std::sync::RwLock<Snapshot>>,
}

impl crate::middleware::admission::Limits for StateLimits {
    fn max_inflight(&self) -> u32 {
        self.settings
            .read()
            .map(|snapshot| snapshot.max_inflight())
            .unwrap_or(256)
    }

    fn max_body_bytes(&self) -> u64 {
        let mb = self
            .settings
            .read()
            .ok()
            .and_then(|snapshot| snapshot.number("gateway.maxBodyMb"))
            .unwrap_or(25.0);
        (mb * 1024.0 * 1024.0) as u64
    }
}
