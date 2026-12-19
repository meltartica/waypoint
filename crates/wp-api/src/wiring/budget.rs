//! Shared runtime budgets: the three scopes, one spend cache, one instance-budget slot.
//!
//! `apps/api/src/services/budgets.ts` keeps its spend cache at module level so the
//! request path does not ask Postgres three times per call. Rust's state is per
//! `AppState`, so the same cache lives here behind a shared `Arc` and the routes read
//! it through `state.admin.budgets`.
//!
//! - **Key, user, instance** caps are all evaluated and the tightest breach wins
//!   ([`wp_admin::budgets::enforce`]). A malformed stored cap means no cap.
//! - **The instance cap** is `system_settings["budget.instance"]`, parsed per read and
//!   cached for the same ten seconds as spend. A write must call [`BudgetService::invalidate`].
//! - **Spend** comes through [`SpendSource`], whose cache is the documented ten-second
//!   ceiling. A policy edit must call `invalidate` so a lowered cap does not inherit an
//!   old cached count.
//! - **Errors are refusals**, not silent uncapped traffic: a spend read that cannot
//!   answer is a 502 `UPSTREAM_UNAVAILABLE`, matching the dashboard's `/budgets`.

use std::sync::Arc;

use chrono::{Duration, NaiveDateTime};
use futures::future::BoxFuture;
use serde_json::Value;
use sqlx::PgPool;
use tokio::sync::Mutex;

use wp_admin::budgets::check::{
    evaluate, BudgetStatus, Evaluation, SpendCache, SpendSource, BUDGET_CACHE_TTL_SECS,
};
use wp_admin::budgets::{
    enforce, parse_budget, Budget, BudgetParse, BudgetScope, Enforcement,
};
use wp_admin::Error;
use wp_db::models::gateway_key::{Budget as StoredBudget, GatewayKeyRow};

use crate::error::ApiError;
use crate::middleware::protocol_auth::{PolicyVerdict};
use crate::wiring::key_policy::BudgetGate;

/// The one key the instance cap lives under, matching TypeScript's `INSTANCE_BUDGET_KEY`.
pub const INSTANCE_BUDGET_KEY: &str = "budget.instance";

/// A user's stored cap and the label its email gives a warning message.
#[derive(Debug, Clone, PartialEq)]
pub struct UserBudget {
    /// The owner's email, passed as the user-scope label.
    pub email: String,
    /// Raw `users.budget` JSON; a malformed value parses to no cap.
    pub budget: Value,
}

/// Reads the two budget columns that are not already on the authenticated key row.
pub trait BudgetReader: Send + Sync {
    /// One user's email and raw budget, or `None` when the user is missing.
    fn user<'a>(
        &'a self,
        user_id: &'a str,
    ) -> BoxFuture<'a, Result<Option<UserBudget>, Error>>;

    /// The raw `system_settings["budget.instance"]` value, or `None` when absent.
    fn instance<'a>(&'a self) -> BoxFuture<'a, Result<Option<Value>, Error>>;
}

/// The production reader: two single-row indexed lookups, never called on a cache hit.
pub struct PgBudgetReader {
    pool: PgPool,
}

impl PgBudgetReader {
    /// Wrap the shared pool.
    pub fn new(pool: PgPool) -> Self {
        Self { pool }
    }
}

impl BudgetReader for PgBudgetReader {
    fn user<'a>(
        &'a self,
        user_id: &'a str,
    ) -> BoxFuture<'a, Result<Option<UserBudget>, Error>> {
        Box::pin(async move {
            let row: Option<(String, Option<Value>)> =
                sqlx::query_as("SELECT email, budget FROM users WHERE id = $1")
                    .bind(user_id)
                    .fetch_optional(&self.pool)
                    .await
                    .map_err(|err| Error::Unavailable {
                        what: format!("user budget read failed: {err}"),
                    })?;
            Ok(row.map(|(email, budget)| UserBudget {
                email,
                budget: budget.unwrap_or(Value::Null),
            }))
        })
    }

    fn instance<'a>(&'a self) -> BoxFuture<'a, Result<Option<Value>, Error>> {
        Box::pin(async move {
            sqlx::query_scalar::<_, Value>("SELECT value FROM system_settings WHERE key = $1")
                .bind(INSTANCE_BUDGET_KEY)
                .fetch_optional(&self.pool)
                .await
                .map_err(|err| Error::Unavailable {
                    what: format!("instance budget read failed: {err}"),
                })
        })
    }
}

/// A reader with no stored caps, for fixtures and tests.
pub struct NoBudgets;

impl BudgetReader for NoBudgets {
    fn user<'a>(
        &'a self,
        _user_id: &'a str,
    ) -> BoxFuture<'a, Result<Option<UserBudget>, Error>> {
        Box::pin(async { Ok(None) })
    }

    fn instance<'a>(&'a self) -> BoxFuture<'a, Result<Option<Value>, Error>> {
        Box::pin(async { Ok(None) })
    }
}

fn parsed(stored: &Value) -> Option<Budget> {
    match parse_budget(stored) {
        BudgetParse::Budget(budget) => Some(budget),
        BudgetParse::None | BudgetParse::Rejected { .. } => None,
    }
}

fn stored_budget_json(budget: &StoredBudget) -> Value {
    serde_json::to_value(budget).unwrap_or(Value::Null)
}

/// The shared budget evaluator and its caches.
pub struct BudgetService {
    reader: Arc<dyn BudgetReader>,
    source: Arc<dyn SpendSource>,
    spend: Mutex<SpendCache>,
    instance: Mutex<Option<(Option<Value>, NaiveDateTime)>>,
}

impl BudgetService {
    /// Build the one shared service from a budget reader and spend source.
    pub fn new(
        reader: Arc<dyn BudgetReader>,
        source: Arc<dyn SpendSource>,
    ) -> Self {
        Self {
            reader,
            source,
            spend: Mutex::new(SpendCache::documented()),
            instance: Mutex::new(None),
        }
    }

    /// Drop every cached spend and instance-budget figure after a policy edit.
    pub async fn invalidate(&self) {
        self.spend.lock().await.invalidate();
        *self.instance.lock().await = None;
    }

    /// Evaluate one parsed cap in its scope against recorded spend.
    pub async fn evaluate_scope(
        &self,
        scope: BudgetScope,
        id: Option<&str>,
        label: Option<&str>,
        budget: Budget,
        now: NaiveDateTime,
    ) -> Result<BudgetStatus, Error> {
        let spec = Evaluation {
            scope,
            id,
            label,
            budget,
            now,
        };
        let mut cache = self.spend.lock().await;
        evaluate(&spec, self.source.as_ref(), &mut cache).await
    }

    async fn instance_budget(&self, now: NaiveDateTime) -> Result<Option<Budget>, Error> {
        {
            let cache = self.instance.lock().await;
            if let Some((stored, at)) = cache.as_ref() {
                if now - *at < Duration::seconds(BUDGET_CACHE_TTL_SECS) {
                    return Ok(stored.as_ref().and_then(parsed));
                }
            }
        }
        let stored = self.reader.instance().await?;
        *self.instance.lock().await = Some((stored.clone(), now));
        Ok(stored.as_ref().and_then(parsed))
    }

    /// All three scopes for a gateway-key caller, in key → user → instance order.
    pub async fn statuses_for_key(
        &self,
        key: &GatewayKeyRow,
        now: NaiveDateTime,
    ) -> Result<Vec<BudgetStatus>, Error> {
        let mut statuses = Vec::new();
        if let Some(stored) = key.budget.value() {
            if let Some(budget) = parsed(&stored_budget_json(stored)) {
                statuses.push(
                    self.evaluate_scope(
                        BudgetScope::Key,
                        Some(&key.id),
                        Some(&key.name),
                        budget,
                        now,
                    )
                    .await?,
                );
            }
        }
        let user = self.reader.user(&key.user_id).await?;
        if let Some(user) = user {
            if let Some(budget) = parsed(&user.budget) {
                statuses.push(
                    self.evaluate_scope(
                        BudgetScope::User,
                        Some(&key.user_id),
                        Some(&user.email),
                        budget,
                        now,
                    )
                    .await?,
                );
            }
        }
        if let Some(budget) = self.instance_budget(now).await? {
            statuses.push(
                self.evaluate_scope(
                    BudgetScope::Instance,
                    None,
                    Some("Instance"),
                    budget,
                    now,
                )
                .await?,
            );
        }
        Ok(statuses)
    }

    /// The user and instance scopes for a dashboard-JWT generation caller.
    pub async fn statuses_for_user(
        &self,
        user_id: &str,
        now: NaiveDateTime,
    ) -> Result<Vec<BudgetStatus>, Error> {
        let mut statuses = Vec::new();
        if let Some(user) = self.reader.user(user_id).await? {
            if let Some(budget) = parsed(&user.budget) {
                statuses.push(
                    self.evaluate_scope(
                        BudgetScope::User,
                        Some(user_id),
                        Some(&user.email),
                        budget,
                        now,
                    )
                    .await?,
                );
            }
        }
        if let Some(budget) = self.instance_budget(now).await? {
            statuses.push(
                self.evaluate_scope(
                    BudgetScope::Instance,
                    None,
                    Some("Instance"),
                    budget,
                    now,
                )
                .await?,
            );
        }
        Ok(statuses)
    }
}

/// Turn evaluated caps into the auth layer's verdict.
pub fn verdict(statuses: &[BudgetStatus]) -> PolicyVerdict {
    match enforce(statuses) {
        Enforcement::Pass => PolicyVerdict::Allow,
        Enforcement::Warn { header, .. } => PolicyVerdict::Warn(header.1),
        Enforcement::Block {
            code,
            message,
            retry_after,
            ..
        } => PolicyVerdict::Refuse(ApiError::rate_limited(code, message, retry_after)),
    }
}

impl BudgetGate for BudgetService {
    fn check<'a>(
        &'a self,
        key: &'a GatewayKeyRow,
        now: NaiveDateTime,
    ) -> BoxFuture<'a, PolicyVerdict> {
        Box::pin(async move {
            match self.statuses_for_key(key, now).await {
                Ok(statuses) => verdict(&statuses),
                Err(err) => PolicyVerdict::Refuse(ApiError::new(
                    err.status(),
                    err.code(),
                    err.to_string(),
                )),
            }
        })
    }
}

#[cfg(test)]
mod tests;
