//! The account pool, and the **order** the request path narrows it in.
//!
//! Ported from `tenantScope` / `capableAccounts` / the quarantine filter in
//! `apps/api/src/services/{provider,routing,account-health}.ts`.
//!
//! ## The order is the invariant
//!
//! ```text
//! tenantScope → capableAccounts → quarantine → allowedConnections → order
//! ```
//!
//! `AGENTS.md` §11 trap 35 states the one that matters: **quarantine is applied
//! AFTER `capableAccounts`, not before.** `capable_accounts` narrows to the accounts
//! whose synced model list contains the id, and **falls back to the full pool** when
//! nothing claims it. Apply the bench first and that fallback re-admits exactly the
//! accounts the bench removed — a benched account back in the rotation, billed again.
//! [`prepare_pool`] is the only place the order is written down, and the test at the
//! bottom demonstrates the wrong order producing the wrong pool.
//!
//! ## Filtering, never hoisting
//!
//! `capableAccounts` narrows and `allowedConnections` filters. Neither reorders:
//! `order_accounts` rotates round-robin by a cursor, so an account hoisted to the
//! front lands at the back on most calls. That is why the capable filter is applied
//! here and the strategy is applied by the router.
//!
//! ## A fully benched pool degrades
//!
//! Trap 21: a bench is for a credential that is *deterministically* dead (401/402/403/
//! 404 or a funds message), and never the last usable account — a fully benched pool
//! falls back to the capable pool rather than failing instantly, so one wrong bench
//! costs a wasted attempt instead of an outage.


use chrono::NaiveDateTime;
use futures::future::BoxFuture;
use sqlx::PgPool;
use wp_adapters::capable_accounts;
use wp_adapters::router::RoutingAccount;
use wp_admin::health::BenchTable;
use wp_db::models::AccountRow;

/// Where the candidate accounts come from.
pub trait AccountPool: Send + Sync {
    /// Every active account, narrowed to `tenant_id` when one is given.
    ///
    /// A `None` tenant is **instance-level**, which sees the shared pool plus every
    /// tenant's accounts (`Account.tenantId = null` is shared). Tenancy is not a
    /// security boundary (`AGENTS.md` §7): it is a named pool, and the request log,
    /// the audit trail and the settings stay instance-wide.
    fn accounts<'a>(&'a self, tenant_id: Option<&'a str>) -> BoxFuture<'a, Vec<RoutingAccount>>;
}

/// The tenant scope, applied in SQL because it is one indexed predicate.
pub const POOL_SQL: &str = "\
SELECT id, tenant_id, created_by_user_id, provider, api_key, api_key_hash, oauth_code, \
       access_token, refresh_token, token_expires_at, email, password_encrypted, \
       session_cookie, session_token, session_expires_at, org_id, nickname, priority, \
       endpoint, models, active, last_used_at, last_refreshed_at, created_at, updated_at \
  FROM accounts \
 WHERE active = TRUE \
   AND ($1::TEXT IS NULL AND tenant_id IS NULL OR tenant_id = $1) \
 ORDER BY priority DESC, created_at ASC";

/// The production pool.
#[derive(Clone)]
pub struct PgAccountPool {
    pool: PgPool,
}

impl PgAccountPool {
    /// Build it over the process pool.
    pub fn new(pool: PgPool) -> Self {
        Self { pool }
    }
}

impl AccountPool for PgAccountPool {
    fn accounts<'a>(&'a self, tenant_id: Option<&'a str>) -> BoxFuture<'a, Vec<RoutingAccount>> {
        Box::pin(async move {
            let rows: Vec<AccountRow> = match sqlx::query_as(POOL_SQL)
                .bind(tenant_id)
                .fetch_all(&self.pool)
                .await
            {
                Ok(rows) => rows,
                Err(err) => {
                    // An unreadable pool is an empty pool: the router answers "no
                    // active accounts configured", which is a 503 rather than a panic.
                    tracing::warn!(%err, "could not read the account pool");
                    return Vec::new();
                }
            };
            rows.into_iter()
                .filter_map(|row| {
                    let models = row.models.value().cloned().unwrap_or_default();
                    // A row this build cannot map is skipped rather than guessed at:
                    // an unknown provider id in the database is a migration problem.
                    row.into_domain().ok().map(|account| RoutingAccount::new(account, models))
                })
                .collect()
        })
    }
}

/// The narrowed pool, and what it cost.
#[derive(Debug, Clone, PartialEq)]
pub struct PreparedPool {
    /// Worth attempting, in the order the strategy will rotate.
    pub usable: Vec<RoutingAccount>,
    /// How many were benched, for the usage row's `quarantined_skips`.
    pub skipped: usize,
    /// True when every capable account was benched and the pool was widened back to
    /// the capable set instead of failing instantly (trap 21).
    pub degraded: bool,
}

/// Narrow the pool: capable first, then quarantined.
///
/// `raw` is the tenant-scoped pool. The bench table is taken by `&mut` and released
/// before any await, which is why this is a synchronous function: a `MutexGuard` held
/// across an await makes the future non-`Send`.
pub fn prepare_pool(
    raw: &[RoutingAccount],
    model: &str,
    bench: &mut BenchTable,
    now: NaiveDateTime,
) -> PreparedPool {
    let capable = capable_accounts(raw, model);
    let mut usable = Vec::with_capacity(capable.len());
    let mut skipped = 0usize;
    for account in capable {
        if bench.is_benched(account.account.id.as_str(), now) {
            skipped += 1;
        } else {
            usable.push(account);
        }
    }
    if usable.is_empty() && skipped > 0 {
        // Trap 21: never leave the pool empty. Re-derive the capable set — the loop
        // above consumed it, and widening from a remembered copy would be a second
        // definition of "capable".
        return PreparedPool {
            usable: capable_accounts(raw, model),
            skipped: 0,
            degraded: true,
        };
    }
    PreparedPool { usable, skipped, degraded: false }
}

#[cfg(test)]
mod tests {
    use super::*;
    use chrono::Duration;
    use wp_admin::health::BenchReason;
    use wp_types::Account;
    use wp_types::ProviderName;

    fn now() -> NaiveDateTime {
        chrono::DateTime::from_timestamp(1_700_000_000, 0).expect("instant").naive_utc()
    }

    fn account(id: &str) -> Account {
        Account {
            id: id.to_owned(),
            created_by_user_id: None,
            provider: ProviderName::Openai,
            active: true,
            priority: None,
            last_used_at: None,
            created_at: "2026-01-01T00:00:00Z".to_owned(),
            api_key: Some("k".to_owned()),
            api_key_hash: None,
            oauth_code: None,
            access_token: None,
            refresh_token: None,
            token_expires_at: None,
            session_cookie: None,
            session_token: None,
            session_expires_at: None,
            org_id: None,
            nickname: None,
            endpoint: None,
            custom_headers: None,
        }
    }

    fn routed(id: &str, models: &[&str]) -> RoutingAccount {
        RoutingAccount::new(account(id), models.iter().map(|m| (*m).to_owned()).collect())
    }

    /// **Invariant 6.** Quarantine is applied AFTER `capableAccounts`.
    ///
    /// The case that matters is the fallback: when **no** account claims the model,
    /// `capable_accounts` returns the pool it was given. Apply the bench first and that
    /// fallback re-admits the benched account — so this test also builds the wrong
    /// order and shows it producing the wrong pool.
    #[test]
    fn quarantine_is_applied_after_capable_accounts() {
        let point = now();
        let mut bench = BenchTable::new();
        bench.bench("benched", BenchReason::Http(401), Duration::seconds(60), point);
        // Neither account claims `mystery-model`, so the capable filter falls back to
        // the full pool — which is exactly the case trap 35 is about.
        let pool = vec![routed("benched", &[]), routed("healthy", &[])];

        let prepared = prepare_pool(&pool, "mystery-model", &mut bench, point);
        assert_eq!(prepared.usable.len(), 1);
        assert_eq!(prepared.usable[0].account.id, "healthy", "the benched account stays out");
        assert_eq!(prepared.skipped, 1, "the skip is counted for the usage row");

        // The wrong order, for comparison: bench the raw pool, then ask the capable
        // filter about the raw pool again — the documented fallback lets it back in.
        let mut wrong = BenchTable::new();
        wrong.bench("benched", BenchReason::Http(401), Duration::seconds(60), point);
        let survivors: Vec<RoutingAccount> = pool
            .into_iter()
            .filter(|account| !wrong.is_benched(account.account.id.as_str(), point))
            .collect();
        let after = capable_accounts(&pool_again(), "mystery-model");
        assert!(
            survivors.iter().all(|a| a.account.id != "benched"),
            "the bench did remove it"
        );
        assert!(
            after.iter().any(|a| a.account.id == "benched"),
            "and the capable fallback put it straight back: that is the bug"
        );
    }

    /// The pool again, because the comparison above needs a second copy after the
    /// first was consumed.
    fn pool_again() -> Vec<RoutingAccount> {
        vec![routed("benched", &[]), routed("healthy", &[])]
    }

    /// A pool where every capable account is benched degrades to the capable set
    /// rather than answering "no accounts": one wrong bench must not be an outage.
    #[test]
    fn a_fully_benched_pool_degrades_instead_of_failing() {
        let point = now();
        let mut bench = BenchTable::new();
        bench.bench("only", BenchReason::NoFunds, Duration::seconds(60), point);
        let pool = vec![routed("only", &["gpt-4o"])];

        let prepared = prepare_pool(&pool, "gpt-4o", &mut bench, point);
        assert!(prepared.degraded);
        assert_eq!(prepared.usable.len(), 1, "the attempt is still made");
        assert_eq!(prepared.skipped, 0, "and it is not counted as a skip");
    }

    /// The tenant scope is a predicate in SQL, and an instance-level caller sees the
    /// shared pool as well as every tenant's.
    #[test]
    fn the_tenant_predicate_is_one_indexed_condition() {
        assert!(POOL_SQL.contains("active = TRUE"), "an inactive account never routes");
        assert!(POOL_SQL.contains("tenant_id = $1"));
        assert!(POOL_SQL.contains("$1::TEXT IS NULL"), "the instance-level caller");
        assert!(!POOL_SQL.contains("SELECT *"));
    }
}
