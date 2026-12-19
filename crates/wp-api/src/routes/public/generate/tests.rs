//! The generation path's own decisions, provable without a router.

use super::*;
use wp_types::{Account, ProviderName};

/// One account for `provider` claiming `models`.
fn account(id: &str, provider: ProviderName, models: &[&str]) -> RoutingAccount {
    RoutingAccount::new(
        Account {
            id: id.to_owned(),
            created_by_user_id: None,
            provider,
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
        },
        models.iter().map(|m| (*m).to_owned()).collect(),
    )
}

/// A stream reports no provider on the wire, so the row derives it from the capable pool — and
/// prefers the account that actually claims the model over the first one.
#[test]
fn the_served_provider_comes_from_the_account_that_claims_the_model() {
    let accounts = vec![
        account("a1", ProviderName::Groq, &["other-model"]),
        account("a2", ProviderName::Anthropic, &["claude-sonnet-4"]),
    ];
    assert_eq!(served_provider(&accounts, "claude-sonnet-4"), ProviderName::Anthropic);
    assert_eq!(served_provider(&accounts, "unknown"), ProviderName::Groq, "first wins");
    assert_eq!(served_provider(&[], "x"), ProviderName::Openai, "an empty pool still answers");
}

/// A provider-error status is kept as the client saw it; only an abort becomes 499. A 429
/// recorded as a 500 would make every rate-limit aggregate wrong.
#[test]
fn a_routing_failure_keeps_the_status_the_caller_saw() {
    let upstream = RouteError::Exhausted {
        last: None,
        status: 429,
    };
    let failure = Failure::from_route(&upstream);
    assert_eq!(failure.status, 429);
    assert_eq!(failure.code, "provider_error");
    assert!(!failure.aborted);

    let abort = Failure::from_route(&RouteError::Aborted);
    assert_eq!(abort.status, 499);
    assert_eq!(abort.code, "client_abort");
    assert!(abort.aborted);
}

/// An empty pool is a 503 naming the condition, not a 500: the request would work once an
/// operator adds an account.
#[tokio::test]
async fn an_empty_pool_is_a_named_503() {
    use crate::routes::public::harness::{Pool, StubPerson};
    use wp_types::Caller;
    use wp_types::CallerKind;

    let mut state = crate::wiring::testing::state();
    state.providers.pool = std::sync::Arc::new(Pool(Vec::new()));
    let caller = Caller {
        user_id: "user-1".to_owned(),
        gateway_key_id: None,
        kind: CallerKind::DashboardUser,
        permissions: Vec::new(),
        mcp_default: false,
        no_log: false,
        tenant_id: None,
    };
    let failure = pool_for(&state, &caller, "gpt-4o").await.expect_err("no accounts");
    assert_eq!(failure.status, 503);
    assert_eq!(failure.code, "no_accounts");
    let _ = StubPerson::empty();
}

/// The adapter context is scoped to the caller, so OpenCode's conversation id is per person
/// rather than per deployment.
#[test]
fn the_adapter_context_is_scoped_to_the_caller() {
    use wp_types::{Caller, CallerKind};
    let caller = Caller {
        user_id: "user-7".to_owned(),
        gateway_key_id: None,
        kind: CallerKind::DashboardUser,
        permissions: Vec::new(),
        mcp_default: false,
        no_log: false,
        tenant_id: None,
    };
    assert_eq!(adapter_context(&caller).scope(), "user-7");
}

mod budget_and_price {
    use std::sync::Arc;

    use axum::http::StatusCode;
    use futures::future::BoxFuture;
    use serde_json::{json, Value};

    use crate::routes::public::harness::{
        app, bearer, chat_body, post, seams, send, state_with, RecordingAdapter, Rows,
    };
    use crate::wiring::budget::{BudgetReader, BudgetService, UserBudget};
    use crate::wiring::price_cache::PriceCache;
    use wp_admin::budgets::check::SpendSource;
    use wp_admin::budgets::BudgetScope;
    use wp_admin::pricing::PriceRow;
    use wp_admin::Error;

    struct FixedUser(Value);

    impl BudgetReader for FixedUser {
        fn user<'a>(
            &'a self,
            _user_id: &'a str,
        ) -> BoxFuture<'a, Result<Option<UserBudget>, Error>> {
            let budget = self.0.clone();
            Box::pin(async move {
                Ok(Some(UserBudget {
                    email: "user@example.test".into(),
                    budget,
                }))
            })
        }

        fn instance<'a>(&'a self) -> BoxFuture<'a, Result<Option<Value>, Error>> {
            Box::pin(async { Ok(None) })
        }
    }

    struct FixedSpend(f64);

    impl SpendSource for FixedSpend {
        fn spend(
            &self,
            _scope: BudgetScope,
            _id: Option<&str>,
            _start: chrono::NaiveDateTime,
        ) -> BoxFuture<'_, Result<f64, Error>> {
            let spent = self.0;
            Box::pin(async move { Ok(spent) })
        }
    }

    fn budgeted(adapter: Arc<RecordingAdapter>, rows: Arc<Rows>, cap: Value) -> crate::state::AppState {
        let mut state = state_with(adapter, rows, "gpt-4o");
        state.admin.budgets = Arc::new(BudgetService::new(
            Arc::new(FixedUser(cap)),
            Arc::new(FixedSpend(6.0)),
        ));
        state
    }

    #[tokio::test]
    async fn a_completed_row_is_priced_from_the_shared_snapshot() {
        let rows = Arc::new(Rows::default());
        let mut state = state_with(RecordingAdapter::answering("hi"), rows.clone(), "gpt-4o");
        state.admin.prices = Arc::new(PriceCache::seeded(vec![PriceRow::priced(
            "openai", "gpt-4o", "GPT-4o", 2.0, 10.0,
        )]));
        let state = Arc::new(state);
        let token = bearer(&state);
        let response = send(
            &app(state, seams()),
            post("/v1/chat/completions", &chat_body("gpt-4o", false), Some(&token)),
        )
        .await;
        assert_eq!(response.status, StatusCode::OK);
        let recorded = rows.recorded();
        assert_eq!(recorded.len(), 1);
        let expected = (7.0 * 2.0 + 3.0 * 10.0) / 1_000_000.0;
        assert!((recorded[0].cost - expected).abs() < 1e-12, "cost {}", recorded[0].cost);
        assert!(!recorded[0].unpriced);
    }

    #[tokio::test]
    async fn a_blocked_budget_is_a_429_in_the_protocol_envelope_with_no_row() {
        let rows = Arc::new(Rows::default());
        let cap = json!({"limitUsd": 5.0, "period": "month", "action": "block"});
        let state = Arc::new(budgeted(RecordingAdapter::answering("hi"), rows.clone(), cap));
        let token = bearer(&state);
        let response = send(
            &app(state, seams()),
            post("/v1/chat/completions", &chat_body("gpt-4o", false), Some(&token)),
        )
        .await;
        assert_eq!(response.status, StatusCode::TOO_MANY_REQUESTS);
        assert!(response.headers.get("retry-after").is_none(), "a cap has no Retry-After");
        assert_eq!(response.json()["error"]["code"], "budget_exceeded");
        assert_eq!(rows.count(), 0, "a refused request writes no usage row");
    }

    #[tokio::test]
    async fn a_warn_budget_stamps_the_header_on_buffered_and_streamed_responses() {
        for stream in [false, true] {
            let rows = Arc::new(Rows::default());
            let cap = json!({"limitUsd": 5.0, "period": "month", "action": "warn"});
            let state = Arc::new(budgeted(RecordingAdapter::answering("hi"), rows, cap));
            let token = bearer(&state);
            let response = send(
                &app(state, seams()),
                post(
                    "/v1/chat/completions",
                    &chat_body("gpt-4o", stream),
                    Some(&token),
                ),
            )
            .await;
            assert_eq!(response.status, StatusCode::OK, "stream={stream}");
            let warning = response
                .headers
                .get("x-waypoint-budget-warning")
                .expect("warning header")
                .to_str()
                .expect("ascii header");
            assert!(
                warning.starts_with("Spend limit reached for your account: $6.00 of $5.00 used for this month."),
                "{warning}"
            );
        }
    }
}
