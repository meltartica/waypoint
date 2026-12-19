//! Budget scope, cache and invalidation tests without a database.
use super::*;
use serde_json::json;
use std::sync::atomic::{AtomicUsize, Ordering};

use chrono::NaiveDate;
use wp_admin::budgets::BudgetAction;
use wp_db::{AllOrList, JsonColumn};

struct StubSource {
    key: f64,
    user: f64,
    instance: f64,
    calls: AtomicUsize,
}

impl SpendSource for StubSource {
    fn spend(
        &self,
        scope: BudgetScope,
        _id: Option<&str>,
        _start: NaiveDateTime,
    ) -> BoxFuture<'_, Result<f64, Error>> {
        self.calls.fetch_add(1, Ordering::SeqCst);
        let spent = match scope {
            BudgetScope::Key => self.key,
            BudgetScope::User => self.user,
            BudgetScope::Instance => self.instance,
        };
        Box::pin(async move { Ok(spent) })
    }
}

struct StubReader {
    user: Option<UserBudget>,
    instance: Option<Value>,
    user_calls: AtomicUsize,
}

impl BudgetReader for StubReader {
    fn user<'a>(
        &'a self,
        _user_id: &'a str,
    ) -> BoxFuture<'a, Result<Option<UserBudget>, Error>> {
        self.user_calls.fetch_add(1, Ordering::SeqCst);
        let user = self.user.clone();
        Box::pin(async move { Ok(user) })
    }

    fn instance<'a>(&'a self) -> BoxFuture<'a, Result<Option<Value>, Error>> {
        let instance = self.instance.clone();
        Box::pin(async move { Ok(instance) })
    }
}

fn now() -> NaiveDateTime {
    NaiveDate::from_ymd_opt(2026, 12, 18)
        .unwrap()
        .and_hms_opt(12, 0, 0)
        .unwrap()
}

fn key(budget: Value) -> GatewayKeyRow {
    let budget: StoredBudget = serde_json::from_value(budget).unwrap();
    GatewayKeyRow {
        id: "key-1".into(),
        user_id: "user-1".into(),
        name: "laptop".into(),
        key_prefix: "sk_test".into(),
        key_hash: "a".repeat(64),
        active: true,
        allowed_models: JsonColumn::value_of(AllOrList::All),
        rate_limits: JsonColumn::<wp_db::models::gateway_key::RateLimit>::absent(),
        budget: JsonColumn::value_of(budget),
        schedule: JsonColumn::<wp_db::models::gateway_key::KeySchedule>::absent(),
        max_sessions: 0,
        no_log: false,
        auto_resolve: false,
        config_manage: false,
        mcp_default: false,
        allowed_connections: JsonColumn::value_of(AllOrList::All),
        created_at: now(),
        last_used_at: None,
        rotated_at: None,
        previous_key_hash: None,
        previous_key_prefix: None,
        previous_key_expires_at: None,
        expires_at: None,
        updated_at: now(),
    }
}

fn cap(limit: f64, action: &str) -> Value {
    json!({"limitUsd": limit, "period": "month", "action": action})
}

#[tokio::test]
async fn the_lowest_blocking_cap_wins_across_key_user_and_instance() {
    let source = Arc::new(StubSource {
        key: 2.0,
        user: 8.0,
        instance: 50.0,
        calls: AtomicUsize::new(0),
    });
    let reader = Arc::new(StubReader {
        user: Some(UserBudget {
            email: "a@example.test".into(),
            budget: cap(5.0, "block"),
        }),
        instance: Some(cap(100.0, "block")),
        user_calls: AtomicUsize::new(0),
    });
    let service = BudgetService::new(reader, source);
    let statuses = service
        .statuses_for_key(&key(cap(10.0, "warn")), now())
        .await
        .unwrap();
    assert_eq!(statuses.len(), 3);
    match verdict(&statuses) {
        PolicyVerdict::Refuse(err) => {
            assert_eq!(err.status(), 429);
            assert_eq!(err.code(), "budget_exceeded");
            assert!(err.retry_after().is_none());
            assert!(err.message().contains("your account"));
        }
        other => panic!("expected the user block, got {other:?}"),
    }
}

#[tokio::test]
async fn a_malformed_or_zero_cap_means_no_budget_and_spend_is_cached() {
    let source = Arc::new(StubSource {
        key: 0.0,
        user: 6.0,
        instance: 0.0,
        calls: AtomicUsize::new(0),
    });
    let reader = Arc::new(StubReader {
        user: Some(UserBudget {
            email: "a@example.test".into(),
            budget: cap(5.0, "warn"),
        }),
        instance: Some(json!({"limitUsd": 0, "period": "month", "action": "block"})),
        user_calls: AtomicUsize::new(0),
    });
    let service = BudgetService::new(reader.clone(), source.clone());
    let first = service.statuses_for_user("user-1", now()).await.unwrap();
    assert_eq!(first.len(), 1);
    let second = service.statuses_for_user("user-1", now()).await.unwrap();
    assert_eq!(second.len(), 1);
    assert_eq!(source.calls.load(Ordering::SeqCst), 1, "spend is cached");
    assert_eq!(reader.user_calls.load(Ordering::SeqCst), 2, "config is read per call");
    match verdict(&first) {
        PolicyVerdict::Warn(value) => {
            assert!(value.starts_with("Spend limit reached for your account: $6.00 of $5.00"));
        }
        other => panic!("expected a warning, got {other:?}"),
    }
    service.invalidate().await;
    service.statuses_for_user("user-1", now()).await.unwrap();
    assert_eq!(source.calls.load(Ordering::SeqCst), 2, "invalidation drops the cache");
}

#[tokio::test]
async fn a_key_cap_with_no_user_or_instance_still_evaluates() {
    let source = Arc::new(StubSource {
        key: 11.0,
        user: 0.0,
        instance: 0.0,
        calls: AtomicUsize::new(0),
    });
    let reader = Arc::new(StubReader {
        user: None,
        instance: None,
        user_calls: AtomicUsize::new(0),
    });
    let service = BudgetService::new(reader, source);
    let statuses = service
        .statuses_for_key(&key(cap(10.0, "block")), now())
        .await
        .unwrap();
    assert_eq!(statuses.len(), 1);
    assert_eq!(statuses[0].action, BudgetAction::Block);
    assert!(matches!(verdict(&statuses), PolicyVerdict::Refuse(_)));
}
