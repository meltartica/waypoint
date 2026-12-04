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
