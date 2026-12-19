//! **The seam.** Every trait object, every pool, every snapshot a route handler
//! needs — in one type, grouped so that no file and no struct sprawls.
//!
//! Ported from the module-level singletons in `apps/api/src/services/*.ts`. In
//! TypeScript each service imported the Prisma client and its collaborators
//! directly, which is why 42 route handlers and 20 services could not be tested
//! without a database. Here every dependency is a field, and a route handler
//! reaches one through axum's `State<Arc<AppState>>`:
//!
//! ```ignore
//! async fn list_accounts(State(state): State<Arc<AppState>>) -> String {
//!     let pool = &state.infra.pool;                     // a dashboard read
//!     let grants = state.auth.grants.grants("user-1");  // a seam, as declared
//!     format!("max in flight is {}", state.max_inflight())
//! }
//! ```
//!
//! ## Grouping, and why the five sub-structs are not one flat list
//!
//! | Group | What it holds |
//! |---|---|
//! | [`AuthState`] | identity: sessions, accounts, captcha, OIDC, keys, grants |
//! | [`ProviderState`] | the registry, the router and its HTTP seams |
//! | [`FeatureState`] | what a **model** can reach: MCP, search, sandbox, cache, hooks |
//! | [`AdminState`] | what an **operator** looks at: settings, money, quota, usage rows, benches |
//! | [`InfraState`] | the process: the pool, the config, the counters, the clock |
//!
//! ## The one deliberate deviation from "`Arc<dyn ...>` for every seam"
//!
//! Several of `wp-features`' seams (`ChatExecutor`, `ToolRunner`, `SandboxHttp`,
//! `SearchHttp`, `WebhookHttp`, `Spawner`, `HttpTransportClient`, `mcp::Transport`)
//! are declared `async fn in trait`, which is **not object-safe** —
//! `Arc<dyn ChatExecutor>` does not compile. That is not an oversight in that crate:
//! the agent loop takes its two collaborators as generic parameters
//! (`run_loop<E: ChatExecutor, R: ToolRunner>`), which is why the cycle with
//! `wp-adapters` never closes.
//!
//! So those are held as their **concrete wiring type** behind an `Arc`, while every
//! object-safe seam (`wp-auth`, `wp-adapters`, `wp-admin`) is `Arc<dyn ...>`. A
//! handler gets the same ergonomics either way: `state.features.tools.run(..)` and
//! `state.auth.session_store.find(..)` are both a method call on a `&self` field.

use std::sync::{Arc, Mutex, RwLock};
use std::time::Instant;

use sqlx::PgPool;
use wp_adapters::oauth::{OAuthClient, TokenStore};
use wp_adapters::router::RouteObserver;
use wp_adapters::{Clock as AdapterClock, Registry, Router, Transport};
use wp_admin::budgets::check::SpendSource;
use wp_admin::health::BenchTable;
use wp_admin::pricing::CatalogSource;
use wp_admin::quota::provider::QuotaReader;
use wp_admin::reqlog::RowSink;
use wp_admin::settings::{Env, Snapshot};
use wp_admin::Clock as AdminClock;
use wp_auth::oidc::sweep::OidcSweeper;
use wp_auth::oidc::{OidcConfig, OidcStateStore, OidcTransport, TicketStore};
use wp_auth::{AccountStore, CaptchaConfig, CaptchaVerifier, JwtSecret, SessionCache, SessionStore};

use crate::middleware::admission::{Admission, AdmissionSnapshot, Limits};
use crate::middleware::audit::AuditSink;
use crate::middleware::protocol_auth::{GrantSource, KeyPolicy, KeySource};
use crate::startup::{Config, ReplicaRole};
use crate::wiring::chat_executor::RouterChatExecutor;
use crate::wiring::mcp_http::ReqwestTransportClient;
use crate::wiring::routing::AccountPool;
use crate::wiring::search_http::SearchHttpClient;
use crate::wiring::setting_store::PgSettingStore;
use crate::wiring::spawner::StdioSpawner;
use crate::wiring::tool_runner::GatewayToolRunner;
use crate::wiring::webhook_http::WebhookClient;

/// Identity: who is calling, and what proves it.
pub struct AuthState {
    /// `sessions` rows, so a revoke is real rather than cosmetic.
    pub session_store: Arc<dyn SessionStore>,
    /// `users` rows, for the login path.
    pub account_store: Arc<dyn AccountStore>,
    /// The in-process memory that makes a repeated request cost nothing.
    pub session_cache: Arc<SessionCache>,
    /// The instance signing key. There is no fallback: a default would be a total
    /// auth bypass, which is why `JwtSecret::from_env` fails instead of guessing.
    pub secret: Arc<JwtSecret>,
    /// The Cap client. Reached only when [`Self::captcha_config`] is `Some`.
    pub captcha: Arc<dyn CaptchaVerifier>,
    /// `Some` iff **both** `CAP_SITE_KEY` and `CAP_SECRET_KEY` are set.
    pub captcha_config: Option<CaptchaConfig>,
    /// OIDC's outbound HTTP: discovery, JWKS and the token exchange.
    pub oidc_transport: Arc<dyn OidcTransport>,
    /// `oidc_states`: DB-backed so SSO survives landing on another replica.
    pub oidc_state: Arc<dyn OidcStateStore>,
    /// `login_tickets`: the single-use hand-off of a server-minted session.
    pub tickets: Arc<dyn TicketStore>,
    /// The sweep that keeps those two tables from being a replay window.
    pub oidc_sweeper: Arc<dyn OidcSweeper>,
    /// `None` when SSO is off, which is the "no button" state rather than a 500.
    pub oidc_config: Option<OidcConfig>,
    /// `gateway_keys` by digest: one round trip, grace window included.
    pub keys: Arc<dyn KeySource>,
    /// A user's permissions, resolved **per request from the database**.
    pub grants: Arc<dyn GrantSource>,
    /// Per-key policy: budget, rate limit, allowed models, schedule.
    pub key_policy: Arc<dyn KeyPolicy>,
}

/// The provider registry, the router, and the seams they were built from.
pub struct ProviderState {
    /// Every spec and adapter, built once at boot.
    pub registry: Arc<Registry>,
    /// The router: which account serves a request, in what order.
    pub router: Arc<Router>,
    /// The only place bytes reach a provider.
    pub transport: Arc<dyn Transport>,
    /// The only place a credential is exchanged.
    pub oauth: Arc<dyn OAuthClient>,
    /// Where a minted short-lived token is cached between requests.
    pub tokens: Arc<dyn TokenStore>,
    /// The adapters' clock: latency and token expiry, injectable.
    pub clock: Arc<dyn AdapterClock>,
    /// Told about every attempt and failure, so a dead account can be benched.
    pub observer: Arc<dyn RouteObserver>,
    /// The active account pool, with the models each account claims.
    pub pool: Arc<dyn AccountPool>,
    /// The built `/v1/models` listing, so an unauthenticated burst does not rebuild it.
    pub catalog_cache: Arc<crate::wiring::catalog_cache::CatalogCache>,
}

/// What a **model** can reach.
pub struct FeatureState {
    /// One buffered turn, over the router. The agent loop's executor.
    pub chat: Arc<RouterChatExecutor>,
    /// One gateway-owned tool call: MCP, web search, python.
    pub tools: Arc<GatewayToolRunner>,
    /// The python sandbox client. **No route**: the container is the boundary.
    pub sandbox: Arc<wp_features::sandbox::SandboxClient<wp_features::sandbox::ReqwestSandboxHttp>>,
    /// Web search: SearXNG by default, Firecrawl when a key is set.
    pub search: Arc<SearchHttpClient>,
    /// Webhook delivery: one attempt, never auto-disabled.
    pub webhooks: Arc<WebhookClient>,
    /// The streamable-HTTP MCP client.
    pub mcp_http: Arc<ReqwestTransportClient>,
    /// The stdio MCP spawner: a registered command only, killed on drop.
    pub spawner: Arc<StdioSpawner>,
}

/// What an **operator** looks at.
pub struct AdminState {
    /// The resolved settings snapshot. Read synchronously, refreshed on a timer.
    pub settings: Arc<RwLock<Snapshot>>,
    /// The environment, injected so the four env-seeded defaults are testable.
    pub settings_env: Arc<dyn Env + Send + Sync>,
    /// The all-or-nothing settings write. `Mutex` because the seam takes `&mut self`.
    pub setting_store: Arc<Mutex<PgSettingStore>>,
    /// Recorded spend, for the three budget scopes.
    pub spend: Arc<dyn SpendSource + Send + Sync>,
    /// The shared budget evaluator and its spend/instance caches.
    pub budgets: Arc<crate::wiring::budget::BudgetService>,
    /// The shared `model_prices` snapshot; refreshed by sync, read per row write.
    pub prices: Arc<crate::wiring::price_cache::PriceCache>,
    /// A provider's remaining allowance, where one is published.
    pub quota: Arc<dyn QuotaReader + Send + Sync>,
    /// The single writer of a `requests` row.
    pub rows: Arc<dyn RowSink + Send + Sync>,
    /// The production queue in front of `rows`; `None` in tests so rows write synchronously.
    pub row_queue: Option<Arc<crate::wiring::row_queue::RowQueue>>,
    /// The models.dev payload, for the price refresh.
    pub catalog: Arc<dyn CatalogSource + Send + Sync>,
    /// Server-local wall clock: a month budget resets on the calendar month.
    pub clock: Arc<dyn AdminClock + Send + Sync>,
    /// The account benches. Instance-wide, because an account is shared.
    pub benches: Arc<Mutex<BenchTable>>,
}

/// The process itself: the pool, the configuration, the counters.
pub struct InfraState {
    /// The Postgres pool. Built **lazily**, so a boot with no database still answers
    /// `/healthz` and reports "not ready" instead of crash-looping.
    pub pool: PgPool,
    /// Everything read from the environment, once, at startup.
    pub config: Arc<Config>,
    /// When this process started, for `uptime`.
    pub started: Instant,
    /// The same instant as Unix milliseconds, for the request path.
    pub started_ms: i64,
    /// The admission counters and the services that drain them.
    pub admission: Arc<Admission>,
    /// The coarse mutation audit's sink, registered **once** in front of everything.
    pub audit: Arc<dyn AuditSink>,
}

impl InfraState {
    /// Wall clock, Unix milliseconds, from a monotonic base.
    ///
    /// Derived from [`Self::started`] rather than read afresh: the request path
    /// wants a cheap number, and a clock that stepped backwards must not make a
    /// revoked session look live again.
    pub fn now_ms(&self) -> i64 {
        self.started_ms.saturating_add(self.started.elapsed().as_millis() as i64)
    }

    /// Unix **seconds**, which is what a JWT's `exp` claim is in.
    pub fn now_seconds(&self) -> i64 {
        self.now_ms().div_euclid(1000)
    }

    /// The role this process is playing.
    pub fn role(&self) -> ReplicaRole {
        self.config.role
    }

    /// This replica's name, for `/healthz`. Never an address and never an id.
    pub fn replica(&self) -> Option<&str> {
        self.config.replica.as_deref()
    }
}

/// Everything a handler or a layer may ask for.
pub struct AppState {
    /// Identity and its proofs.
    pub auth: AuthState,
    /// Providers and routing.
    pub providers: ProviderState,
    /// Model-facing features.
    pub features: FeatureState,
    /// Operator-facing state.
    pub admin: AdminState,
    /// The process.
    pub infra: InfraState,
}

impl AppState {
    /// A token verifier for one request.
    ///
    /// [`wp_auth::Verifier`] borrows its four inputs, so it cannot be stored: it is
    /// built per call. That is the point — a stored verifier would carry a stored
    /// `now_ms`, and a clock frozen at boot expires nothing.
    pub fn verifier(&self, now_ms: i64) -> wp_auth::Verifier<'_> {
        wp_auth::Verifier {
            secret: &self.auth.secret,
            cache: &self.auth.session_cache,
            store: self.auth.session_store.as_ref(),
            now_ms,
        }
    }

    /// Wall clock, Unix milliseconds.
    pub fn now_ms(&self) -> i64 {
        self.infra.now_ms()
    }

    /// The settings snapshot, read-locked.
    pub fn settings(&self) -> std::sync::RwLockReadGuard<'_, Snapshot> {
        self.admin.settings.read().unwrap_or_else(|poison| poison.into_inner())
    }

    /// The effective concurrent-generation cap.
    ///
    /// `0` or a malformed row means **256**, not uncapped: `0` has two plausible
    /// readings, and a cap that silently does nothing is the bug the constant exists
    /// to prevent.
    pub fn max_inflight(&self) -> u32 {
        self.settings().max_inflight()
    }

    /// The body cap in bytes, from `gateway.maxBodyMb`.
    pub fn max_body_bytes(&self) -> u64 {
        let mb = self.settings().number("gateway.maxBodyMb").unwrap_or(25.0);
        let effective = if mb.is_finite() && mb > 0.0 { mb } else { 25.0 };
        (effective * 1024.0 * 1024.0) as u64
    }

    /// The counters `/healthz` reports: numbers only, never an id or an address.
    pub fn admission_snapshot(&self) -> AdmissionSnapshot {
        self.infra.admission.snapshot(self.max_inflight())
    }
}

impl Limits for AppState {
    /// Read through the snapshot on **every** request, so a dashboard change takes
    /// effect without a redeploy — which is why these are methods, not constants.
    fn max_inflight(&self) -> u32 {
        AppState::max_inflight(self)
    }

    fn max_body_bytes(&self) -> u64 {
        AppState::max_body_bytes(self)
    }
}

#[cfg(test)]
mod tests {

    fn epoch() -> chrono::NaiveDateTime {
        chrono::DateTime::from_timestamp(0, 0)
            .expect("the Unix epoch is a valid instant")
            .naive_utc()
    }

    /// The cap is read from the snapshot on every request, not captured at boot.
    /// A layer that cached the value at construction would leave an operator's
    /// dashboard change invisible until a restart, which is exactly the failure the
    /// registry comment warns about.
    #[tokio::test]
    async fn the_effective_cap_is_read_from_the_snapshot_not_frozen() {
        let state = crate::wiring::testing::state();
        assert_eq!(state.max_inflight(), 256, "the declared default 0 is not uncapped");
        assert_eq!(state.max_body_bytes(), 25 * 1024 * 1024);

        {
            let mut snapshot = state.admin.settings.write().expect("settings lock");
            snapshot.load(
                &[wp_db::models::system_setting::SystemSettingRow {
                    key: "gateway.maxInflight".to_owned(),
                    value: wp_db::JsonColumn::value_of(serde_json::json!(7)),
                    updated_at: epoch(),
                }],
                state.admin.settings_env.as_ref(),
            );
        }
        assert_eq!(state.max_inflight(), 7, "a chosen cap takes effect with no restart");
    }
}
