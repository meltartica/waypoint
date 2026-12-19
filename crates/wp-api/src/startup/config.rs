//! The environment, read once.
//!
//! Split out of `startup.rs` because the configuration is the part of startup that
//! grows every time a feature needs a switch, and the boot order is the part that must
//! stay short enough to read in one screen. A file that holds both is the file that
//! eventually has a 300-line `from_env` and a boot sequence nobody dares touch.
//!
//! Everything here is **read once, at startup**. A variable looked up at two call sites
//! is a variable that can disagree with itself after a hot reload.

use super::ReplicaRole;
use crate::wiring;

/// Everything read from the environment, once, at startup.
///
/// One struct rather than a lookup per module: a variable read at two call sites is a
/// variable that can disagree with itself after a hot reload, and the cost of the
/// struct is one `from_env`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Config {
    /// The HTTP port. `PORT`, default 3002 (the container sets 3001).
    pub port: u16,
    /// The dashboard's origin for CORS. `CORS_ORIGIN`.
    pub cors_origin: String,
    /// What this process does. `WAYPOINT_ROLE`.
    pub role: ReplicaRole,
    /// This replica's name, from `HOSTNAME`. Reported by `/healthz`, never an address.
    pub replica: Option<String>,
    /// `WAYPOINT_DATABASE_URL` first, then `DATABASE_URL`.
    ///
    /// Two names because the host `.env` holds the dev URL (`localhost:5432`) and a
    /// container that interpolated it would point at itself (trap 20).
    pub database_url: Option<String>,
    /// `PYTHON_SANDBOX_URL`, when the sandbox is deployed.
    pub python_sandbox_url: Option<String>,
    /// `SEARXNG_URL`.
    pub searxng_url: String,
    /// `FIRECRAWL_API_KEY`, which makes Firecrawl win over SearXNG.
    pub firecrawl_api_key: Option<String>,
    /// How often a `/health` sample is written. `HEALTH_SAMPLE_INTERVAL_MS`.
    pub health_sample_interval_ms: i64,
    /// Where the dashboard documents are fetched from. `WEB_ORIGIN`.
    ///
    /// The compose service name, not a public URL: `/health` is served by the API
    /// container and asks nginx for the two documents from inside the network. A public
    /// origin would put the probe behind the operator's own proxy, so a proxy that is down
    /// would be reported as both pages being down.
    pub web_origin: String,
    /// Where a worker's liveness listener binds. `WORKER_PORT`, default 3003.
    ///
    /// A worker serves no API, so `role.serves_http()` is false — but a container with no
    /// listener cannot be health-checked, and "restart it when it wedges" is the one
    /// operation an operator needs from a scheduler. This is that listener's port.
    pub worker_port: u16,
    /// Where the Codex sign-in callback binds, when this process serves it.
    ///
    /// `CODEX_OAUTH_PORT`, unset by default. It is a **second listener on the same
    /// process** rather than a second binary: OpenAI registers exactly
    /// `http://localhost:1455/auth/callback`, the pending sign-in is a row, and the API
    /// already owns the store and the claims — so a separate process would need the schema
    /// and the code that only exists here. The TS ran it as its own container for a
    /// different reason: its flow state was a module-level `Map`, so two replicas each held
    /// half the sign-ins.
    pub callback_port: Option<u16>,
    /// How long the built `/v1/models` listing is held. `MODEL_CATALOG_TTL_MS`.
    ///
    /// The same variable the TypeScript gateway reads. `0` disables the cache, so every
    /// call rebuilds; absent means [`crate::wiring::catalog_cache::DEFAULT_TTL_MS`].
    pub catalog_ttl_ms: u64,
    /// Which pool shape the URL points at: `WAYPOINT_POOL_MODE=pgbouncer` disables the
    /// prepared-statement cache, which a transaction-mode pooler cannot keep.
    pub pool_mode: wp_db::PoolMode,
    /// Connections this process may hold. `DATABASE_POOL_MAX`.
    pub pool_max: u32,
    /// Where DDL runs when `WAYPOINT_DATABASE_URL` goes through the pooler.
    /// `WAYPOINT_DIRECT_DATABASE_URL`; nothing else reads it.
    pub direct_database_url: Option<String>,
}

impl Config {
    /// The environment variable for the port.
    pub const PORT_ENV: &'static str = "PORT";
    /// The dashboard origin's variable.
    pub const CORS_ENV: &'static str = "CORS_ORIGIN";
    /// The worker's liveness port.
    pub const WORKER_PORT_ENV: &'static str = "WORKER_PORT";
    /// The Codex callback's port. The same name `wp-oauth` reads, so one variable cannot
    /// mean two things.
    pub const CALLBACK_PORT_ENV: &'static str = wp_oauth::PORT_ENV;

    /// Read the process environment.
    pub fn from_env() -> Self {
        let read = |name: &str| {
            std::env::var(name)
                .ok()
                .map(|value| value.trim().to_owned())
                .filter(|value| !value.is_empty())
        };
        Self {
            port: read(Self::PORT_ENV)
                .and_then(|raw| raw.parse().ok())
                .unwrap_or(3002),
            cors_origin: crate::middleware::cors::configured_origin(
                read(Self::CORS_ENV).as_deref(),
            ),
            role: ReplicaRole::parse(read(ReplicaRole::ENV).as_deref()),
            replica: read("HOSTNAME"),
            database_url: read("WAYPOINT_DATABASE_URL").or_else(|| read("DATABASE_URL")),
            python_sandbox_url: read(wiring::sandbox_http::ENV_VAR),
            searxng_url: read(wiring::search_http::SEARXNG_ENV)
                .unwrap_or_else(|| wiring::search_http::DEFAULT_SEARXNG_URL.to_owned()),
            firecrawl_api_key: read(wiring::search_http::FIRECRAWL_ENV),
            health_sample_interval_ms: read("HEALTH_SAMPLE_INTERVAL_MS")
                .and_then(|raw| raw.parse().ok())
                .unwrap_or(300_000),
            web_origin: read(wiring::page_probe::ENV_VAR)
                .unwrap_or_else(|| wiring::page_probe::DEFAULT_ORIGIN.to_owned()),
            worker_port: read(Self::WORKER_PORT_ENV)
                .and_then(|raw| raw.parse().ok())
                .unwrap_or(3003),
            // Absent by default, and an unparseable value is absent rather than 0: port 0
            // asks the OS for anything, which would put a callback on a port nobody
            // registered.
            callback_port: read(Self::CALLBACK_PORT_ENV).and_then(|raw| raw.parse().ok()),
            catalog_ttl_ms: read(crate::wiring::catalog_cache::TTL_ENV)
                .and_then(|raw| raw.parse().ok())
                .unwrap_or(crate::wiring::catalog_cache::DEFAULT_TTL_MS),
            pool_mode: match read("WAYPOINT_POOL_MODE").as_deref() {
                Some(mode) if mode.eq_ignore_ascii_case("pgbouncer") => wp_db::PoolMode::Pgbouncer,
                _ => wp_db::PoolMode::Direct,
            },
            pool_max: read("DATABASE_POOL_MAX")
                .and_then(|raw| raw.parse().ok())
                .unwrap_or(10),
            direct_database_url: read("WAYPOINT_DIRECT_DATABASE_URL"),
        }
    }

    /// A config with no environment behind it, for a test.
    pub fn for_tests() -> Self {
        Self {
            port: 3002,
            cors_origin: crate::middleware::cors::DEFAULT_ORIGIN.to_owned(),
            role: ReplicaRole::All,
            replica: None,
            database_url: None,
            python_sandbox_url: None,
            searxng_url: wiring::search_http::DEFAULT_SEARXNG_URL.to_owned(),
            firecrawl_api_key: None,
            health_sample_interval_ms: 300_000,
            web_origin: wiring::page_probe::DEFAULT_ORIGIN.to_owned(),
            worker_port: 3003,
            // A test that binds 1455 would collide with the developer's own Codex sign-in,
            // so the callback listener is off unless a test asks for it.
            callback_port: None,
            catalog_ttl_ms: crate::wiring::catalog_cache::DEFAULT_TTL_MS,
            pool_mode: wp_db::PoolMode::Direct,
            pool_max: 10,
            direct_database_url: None,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The default a container gets when nobody set `WORKER_PORT`. A worker with no
    /// listener is a container the healthcheck cannot see, and Compose then reports it
    /// healthy while it is wedged.
    #[test]
    fn a_worker_port_is_always_present() {
        assert_eq!(Config::for_tests().worker_port, 3003);
    }

    /// The callback is off unless asked for, so a test run never binds 1455.
    #[test]
    fn the_callback_is_opt_in() {
        assert_eq!(Config::for_tests().callback_port, None);
    }
}
