//! Pool construction and the statement-cache policy.
//!
//! The pool is built **lazily**: `wp-db` never opens a connection at
//! construction, so a binary that links this crate still starts when Postgres is
//! down and `/healthz` can answer "not ready" instead of the process failing to
//! boot. Nothing in this crate connects during `cargo test`.
//!
//! ## Why the statement cache is a policy and not a constant
//!
//! sqlx prepares each statement on the first execution and caches it per
//! **connection**. That is free speed against a direct Postgres, and it is a bug
//! behind pgbouncer in `transaction` pooling mode: the prepared statement lives on
//! whichever backend the connection happened to be attached to, and the next
//! transaction may land on a different one, so the server answers
//! `prepared statement "sqlx_s_1" does not exist`. The usual counter-argument
//! ("it only fails under load") is what makes it a deployment surprise rather than
//! a development one.
//!
//! So [`PoolMode::Pgbouncer`] sets the cache to zero, which also makes sqlx use
//! simple, non-persistent statements. The rest of the numbers are deliberately
//! modest: this gateway holds a connection for the length of a query, not for the
//! length of a stream — the streaming path awaits a provider, not a row — so a
//! large pool buys nothing and multiplies Postgres backends across replicas.

use std::str::FromStr;
use std::time::Duration;

use sqlx::postgres::{PgConnectOptions, PgPool, PgPoolOptions};

use crate::error::Result;

/// How the database is reached, which decides the statement-cache policy.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum PoolMode {
    /// Straight to Postgres. A prepared-statement cache is safe and worth having.
    #[default]
    Direct,
    /// Through pgbouncer in `transaction` mode, where the cache is unsafe.
    Pgbouncer,
}

/// The effective statement cache.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum StatementCache {
    /// Cache up to this many statements per connection.
    Sized(usize),
    /// No cache, and no persisted statements.
    Disabled,
}

impl StatementCache {
    /// The capacity handed to [`PgConnectOptions::statement_cache_capacity`].
    #[must_use]
    pub const fn capacity(self) -> usize {
        match self {
            Self::Sized(n) => n,
            Self::Disabled => 0,
        }
    }

    /// False when statements must not be prepared once and reused.
    ///
    /// Mirrors what sqlx does with a zero capacity, exposed so a test can assert
    /// the policy without reading sqlx internals.
    #[must_use]
    pub const fn persistent(self) -> bool {
        match self {
            Self::Sized(_) => true,
            Self::Disabled => false,
        }
    }
}

/// Everything [`connect_options`] and [`build`] need. `Copy`, so a service can
/// clone it into a few background tasks without a lock.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct PoolSettings {
    /// Upper bound on connections held by this process.
    pub max_connections: u32,
    /// Connections opened eagerly on the first connect.
    pub min_connections: u32,
    /// How long a caller waits for a free connection before erroring.
    pub acquire_timeout: Duration,
    /// Idle connections are closed after this long.
    pub idle_timeout: Option<Duration>,
    /// Hard ceiling on a connection's age, so a failover is eventually noticed.
    pub max_lifetime: Option<Duration>,
    /// Statement-cache policy.
    pub statement_cache: StatementCache,
    /// Reported in `pg_stat_activity.application_name`, so one replica's queries
    /// can be told from another's.
    pub application_name: &'static str,
}

impl Default for PoolSettings {
    fn default() -> Self {
        Self::for_mode(PoolMode::Direct)
    }
}

impl PoolSettings {
    /// The defaults for one deployment shape.
    #[must_use]
    pub const fn for_mode(mode: PoolMode) -> Self {
        let statement_cache = match mode {
            PoolMode::Direct => StatementCache::Sized(128),
            PoolMode::Pgbouncer => StatementCache::Disabled,
        };
        Self {
            max_connections: 10,
            min_connections: 0,
            acquire_timeout: Duration::from_secs(5),
            idle_timeout: Some(Duration::from_secs(600)),
            max_lifetime: Some(Duration::from_secs(1_800)),
            statement_cache,
            application_name: "waypoint",
        }
    }
}

/// Turn a `postgres://` URL plus settings into connect options.
///
/// A separate function from [`build`] so the URL parse, the only part that can
/// fail for a reason other than "the server is down", is testable without a
/// server.
pub fn connect_options(url: &str, settings: &PoolSettings) -> Result<PgConnectOptions> {
    let options = PgConnectOptions::from_str(url)?;
    Ok(options
        .statement_cache_capacity(settings.statement_cache.capacity())
        .application_name(settings.application_name))
}

/// Build a pool that connects on first use.
///
/// Lazy on purpose: a boot sequence that awaits a connection turns a database
/// blip into a crash loop, and the health endpoints exist to report readiness.
pub fn build(url: &str, settings: &PoolSettings) -> Result<PgPool> {
    let options = connect_options(url, settings)?;
    Ok(PgPoolOptions::new()
        .max_connections(settings.max_connections)
        .min_connections(settings.min_connections)
        .acquire_timeout(settings.acquire_timeout)
        .idle_timeout(settings.idle_timeout)
        .max_lifetime(settings.max_lifetime)
        .test_before_acquire(false)
        .connect_lazy_with(options))
}

/// One `SELECT 1`, for a health check.
///
/// Deliberately not `SELECT 1 FROM users`: a health check that touches a table
/// fails during a migration window and reports "the database is broken" for what
/// is a schema being rewritten.
pub async fn ping(pool: &PgPool) -> Result<()> {
    sqlx::query("SELECT 1").execute(pool).await?;
    Ok(())
}

/// The migrations embedded from `migrations/`.
///
/// Embedded at compile time (`sqlx::migrate!` reads the directory, not a
/// database), so the binary carries its own schema and a migration cannot go
/// missing from a container image.
pub static MIGRATOR: sqlx::migrate::Migrator = sqlx::migrate!("./migrations");

/// The version of the one migration that a database older than this crate already has.
///
/// `0001_init.sql` is the schema `prisma db push` used to build; such a database has every
/// object it creates but no `_sqlx_migrations` row. See [`adopt_legacy`].
pub const LEGACY_BASELINE: i64 = 1;

/// Record the baseline migration as applied on a database this crate did not create.
///
/// The stack's database was built by `prisma db push` before this crate owned the schema:
/// every object `0001` creates is there and `_sqlx_migrations` is not, so `Migrator::run`
/// would stop on the first `CREATE TABLE`. Writing the row is what a baseline is — the schema
/// is already in place — and the checksum comes from the embedded file, so a later edit to
/// `0001` still fails loudly instead of being applied over a schema it does not describe.
///
/// A no-op everywhere else: an empty database (no `roles`) and an already-migrated database
/// (the table exists) both skip it. `ON CONFLICT DO NOTHING` makes two replicas starting
/// together harmless; `Migrator::run` takes its own advisory lock around what follows.
async fn adopt_legacy(pool: &PgPool) -> Result<()> {
    let legacy: bool = sqlx::query_scalar(
        "SELECT to_regclass('public.roles') IS NOT NULL \
         AND to_regclass('public._sqlx_migrations') IS NULL",
    )
    .fetch_one(pool)
    .await?;
    if !legacy {
        return Ok(());
    }
    let baseline = MIGRATOR
        .iter()
        .find(|migration| migration.version == LEGACY_BASELINE)
        .expect("migrations/0001_init.sql is embedded at compile time");
    // The table sqlx itself would create, verbatim: this runs before the migrator, so nothing
    // else has made it yet.
    sqlx::query(
        "CREATE TABLE IF NOT EXISTS _sqlx_migrations (\
         version BIGINT PRIMARY KEY, description TEXT NOT NULL, \
         installed_on TIMESTAMPTZ NOT NULL DEFAULT now(), success BOOLEAN NOT NULL, \
         checksum BYTEA NOT NULL, execution_time BIGINT NOT NULL)",
    )
    .execute(pool)
    .await?;
    sqlx::query(
        "INSERT INTO _sqlx_migrations (version, description, success, checksum, execution_time) \
         VALUES ($1, $2, true, $3, 0) ON CONFLICT (version) DO NOTHING",
    )
    .bind(baseline.version)
    .bind(baseline.description.as_ref())
    .bind(baseline.checksum.as_ref())
    .execute(pool)
    .await?;
    tracing::info!(
        version = baseline.version,
        "adopted a database created before this crate owned the schema"
    );
    Ok(())
}

/// Apply the embedded migrations, baselining a database that predates them.
///
/// Refuses to run migrations that this build does not know about, and refuses a changed
/// checksum. Safe to call from every replica: sqlx takes a Postgres advisory lock for the
/// duration, so a `worker` starting beside an `api` waits instead of racing it through a
/// schema change.
pub async fn migrate(pool: &PgPool) -> Result<()> {
    adopt_legacy(pool).await?;
    MIGRATOR.run(pool).await?;
    Ok(())
}

/// A URL with the password masked, for a log line.
///
/// A pool error message is quoted into logs and issue reports; the connection
/// string is not a safe thing to print whole.
#[must_use]
pub fn redact_url(url: &str) -> String {
    match url.split_once('@') {
        Some((head, tail)) => match head.rfind(':') {
            Some(at) => format!("{}:***@{}", &head[..at], tail),
            None => format!("{head}@***"),
        },
        None => url.to_owned(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The pgbouncer note, made executable: transaction pooling cannot reuse a
    /// prepared statement, so the cache must be off and nothing may be persisted.
    #[test]
    fn pgbouncer_disables_the_statement_cache() {
        let settings = PoolSettings::for_mode(PoolMode::Pgbouncer);
        assert_eq!(settings.statement_cache, StatementCache::Disabled);
        assert_eq!(settings.statement_cache.capacity(), 0);
        assert!(!settings.statement_cache.persistent());
    }

    /// Direct mode keeps the cache, and it stays bounded.
    #[test]
    fn direct_mode_keeps_a_bounded_statement_cache() {
        let cache = PoolSettings::for_mode(PoolMode::Direct).statement_cache;
        assert!(cache.persistent());
        let capacity = cache.capacity();
        assert!(capacity > 0 && capacity <= 512, "capacity {capacity} is unbounded");
    }

    /// The URL is the only argument that can be wrong without a server, so the
    /// parse is where a configuration typo must surface.
    #[test]
    fn a_malformed_url_fails_before_any_connection() {
        assert!(connect_options("not-a-url", &PoolSettings::default()).is_err());
        assert!(connect_options("postgres://u@localhost/db", &PoolSettings::default()).is_ok());
    }

    /// A connection string reaches logs; its password must not.
    #[test]
    fn the_password_never_reaches_a_log_line() {
        let redacted = redact_url("postgres://waypoint:hunter2@db:5432/waypoint");
        assert!(!redacted.contains("hunter2"));
        assert!(redacted.contains("db:5432/waypoint"));
        assert_eq!(redact_url("postgres://db/waypoint"), "postgres://db/waypoint");
    }

    /// The migration directory is embedded at compile time; if a file were renamed or deleted
    /// this test fails to build the assertion instead of failing at a deploy.
    #[test]
    fn the_migrations_are_embedded() {
        let versions: Vec<i64> = MIGRATOR.iter().map(|migration| migration.version).collect();
        assert_eq!(
            versions,
            vec![1, 2, 3],
            "0001 baseline, 0002 parity half, 0003 conversation search trigram indexes"
        );
        assert!(MIGRATOR.version_exists(LEGACY_BASELINE));
    }
}
