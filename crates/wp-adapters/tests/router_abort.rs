//! Invariant 3: an abort is a cancellation, not a provider failure.
//!
//! It neither retries nor fails over, and it never quarantines an account. Every one of
//! those turns "the user pressed Stop" into additional upstream work.

mod support;

use std::sync::Arc;

use support::{account, drain, request, routed, RecordingObserver, Script, Scripted};

use wp_adapters::{Adapter, AdapterError, ProviderName, RetryPolicy, RouteError, RouteRequest};
use wp_types::{FallbackChain as Chain, RoutingStrategy};

fn chain(strategy: RoutingStrategy, providers: &[ProviderName]) -> Chain {
    Chain {
        strategy,
        providers: providers.to_vec(),
    }
}
#[tokio::test]
async fn an_abort_is_a_cancellation_not_a_provider_failure() {
    let token = tokio_util::sync::CancellationToken::new();
    let aborting = Arc::new(Scripted::new(
        ProviderName::Codex,
        Script::StreamAbortsAfterFirst("hi", token.clone()),
    ));
    let other = Arc::new(Scripted::new(
        ProviderName::Anthropic,
        Script::StreamOk(vec!["must not be reached"]),
    ));
    let router = support::router(&[
        aborting.clone() as Arc<dyn Adapter>,
        other.clone() as Arc<dyn Adapter>,
    ]);
    let mut codex = account("a", ProviderName::Codex);
    codex.priority = Some(1);
    let mut anthropic = account("b", ProviderName::Anthropic);
    anthropic.priority = Some(2);
    let pool = vec![routed(codex, &[]), routed(anthropic, &[])];
    let chain = chain(RoutingStrategy::Priority, &[]);
    let request = request("m");
    let context = wp_adapters::AdapterContext::new().with_cancel(token);
    let observer = RecordingObserver::new();
    let native: Vec<ProviderName> = Vec::new();
    let route = RouteRequest {
        request: &request,
        accounts: &pool,
        chain: &chain,
        context: &context,
        observer: &observer,
        retry: RetryPolicy::none(),
        native: &native,
    };

    let (_events, error) = drain(router.stream_or_buffered(&route)).await;
    assert!(
        matches!(error, Some(RouteError::Aborted)),
        "an abort must surface as a cancellation: {error:?}"
    );
    // Exactly one upstream attempt, no failover, no quarantine event.
    assert_eq!(aborting.streams(), 1, "exactly one upstream attempt");
    assert_eq!(other.streams(), 0, "a cancelled request must not fail over");
    assert_eq!(observer.attempts(), vec!["a".to_owned()]);
    assert!(
        observer.failures().is_empty(),
        "a cancellation must never be reported as a failure (it would quarantine the account)"
    );
    // Validation is not touched either: nothing told the router this account is bad.
    assert_eq!(aborting.validate_calls.load(std::sync::atomic::Ordering::SeqCst), 0);
}

/// Invariant 3 on the buffered path: the retry loop does not re-attempt after a cancel,
/// and the account is not quarantined.
#[tokio::test]
async fn a_buffered_abort_does_not_retry_or_quarantine() {
    let adapter = Arc::new(Scripted::new(
        ProviderName::Codex,
        Script::StreamFailsBefore(AdapterError::Aborted),
    ));
    let router = support::router(&[adapter.clone() as Arc<dyn Adapter>]);
    let pool = vec![routed(account("a", ProviderName::Codex), &[])];
    let chain = chain(RoutingStrategy::RoundRobin, &[]);
    let request = request("m");
    let token = tokio_util::sync::CancellationToken::new();
    token.cancel();
    let context = wp_adapters::AdapterContext::new().with_cancel(token);
    let observer = RecordingObserver::new();
    let native: Vec<ProviderName> = Vec::new();
    let route = RouteRequest {
        request: &request,
        accounts: &pool,
        chain: &chain,
        context: &context,
        observer: &observer,
        retry: RetryPolicy {
            max_retries: 3,
            ..RetryPolicy::default()
        },
        native: &native,
    };
    let outcome = router.route(&route).await;
    assert!(matches!(outcome, Err(RouteError::Aborted)), "{outcome:?}");
    assert_eq!(adapter.chats(), 0, "a cancelled request is never sent");
    assert!(observer.failures().is_empty());
}
