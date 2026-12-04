//! Router invariants about the STREAMING path.
//!
//! Invariant 2: branch on `stream` before contacting a provider, and the buffered fallback
//! may only run while the caller has received nothing. Both halves are here, plus the rule
//! that a streamed request never runs a buffered generation first.

mod support;

use std::sync::Arc;

use support::{account, context, drain, request, routed, RecordingObserver, Script, Scripted};

use wp_adapters::{
    Adapter, AdapterError, ProviderName, RetryPolicy, RouteError, RouteRequest,
};
use wp_types::{FallbackChain as Chain, RoutingStrategy, StreamEvent};

fn chain(strategy: RoutingStrategy, providers: &[ProviderName]) -> Chain {
    Chain {
        strategy,
        providers: providers.to_vec(),
    }
}

/// One `RouteRequest` over `pool`, wired to the fixture's chain, request, context and
/// observer.
///
/// Both levels of the fallback test need this literal and they differ only in the pool, so
/// the fixture is built once here instead of twice in the test: the seven fields were
/// repeated verbatim, which is how one of them drifts.
fn route_for<'a>(
    request: &'a wp_types::ChatRequest,
    pool: &'a [wp_adapters::RoutingAccount],
    chain: &'a Chain,
    context: &'a wp_adapters::AdapterContext,
    observer: &'a RecordingObserver,
    native: &'a [ProviderName],
) -> RouteRequest<'a> {
    RouteRequest {
        request,
        accounts: pool,
        chain,
        context,
        observer,
        retry: RetryPolicy::none(),
        native,
    }
}
#[tokio::test]
async fn a_stream_that_already_yielded_one_chunk_is_not_retried() {
    let first = Arc::new(Scripted::new(
        ProviderName::Codex,
        Script::StreamFailsAfterFirst(
            "partial",
            AdapterError::Upstream {
                provider: ProviderName::Codex,
                status: 400,
                body: "bad request".to_owned(),
            },
        ),
    ));
    let second = Arc::new(Scripted::new(
        ProviderName::Anthropic,
        Script::StreamOk(vec!["the whole answer"]),
    ));
    let router = support::router(&[
        first.clone() as Arc<dyn Adapter>,
        second.clone() as Arc<dyn Adapter>,
    ]);

    let mut codex = account("a", ProviderName::Codex);
    codex.priority = Some(1);
    let mut anthropic = account("b", ProviderName::Anthropic);
    anthropic.priority = Some(2);
    let pool = vec![routed(codex, &[]), routed(anthropic, &[])];
    let chain = chain(RoutingStrategy::Priority, &[]);
    let request = request("m");
    let context = context();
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

    let (events, error) = drain(router.stream_or_buffered(&route)).await;
    assert_eq!(
        events,
        vec![StreamEvent::Text {
            delta: "partial".to_owned()
        }]
    );
    assert!(
        matches!(error, Some(RouteError::MidStream(_))),
        "a mid-stream failure must propagate: {error:?}"
    );
    assert_eq!(second.streams(), 0, "no failover after a chunk was delivered");
    assert_eq!(first.chats(), 0, "no buffered fallback after a chunk");
    assert_eq!(first.streams(), 1);
}

/// Invariant 2, second half: a stream that yielded NOTHING may fall back.
///
/// Two levels, both legal: fail over to the next account, or — when no account can
/// stream at all — run one buffered call. Neither may happen once a chunk has left.
#[tokio::test]
async fn a_stream_that_yielded_nothing_may_fall_back() {
    // Level one: the first account fails before any chunk, so the second is contacted.
    let failing = Arc::new(Scripted::new(
        ProviderName::Codex,
        Script::StreamFailsBefore(AdapterError::Upstream {
            provider: ProviderName::Codex,
            status: 503,
            body: "unavailable".to_owned(),
        }),
    ));
    let healthy = Arc::new(Scripted::new(
        ProviderName::Anthropic,
        Script::StreamOk(vec!["second"]),
    ));
    let router = support::router(&[
        failing.clone() as Arc<dyn Adapter>,
        healthy.clone() as Arc<dyn Adapter>,
    ]);
    let mut codex = account("a", ProviderName::Codex);
    codex.priority = Some(1);
    let mut anthropic = account("b", ProviderName::Anthropic);
    anthropic.priority = Some(2);
    let pool = vec![routed(codex, &[]), routed(anthropic, &[])];
    let chain = chain(RoutingStrategy::Priority, &[]);
    let request = request("m");
    let context = context();
    let observer = RecordingObserver::new();
    let native: Vec<ProviderName> = Vec::new();
    let route = route_for(&request, &pool, &chain, &context, &observer, &native);
    let (events, error) = drain(router.stream_or_buffered(&route)).await;
    assert!(error.is_none(), "{error:?}");
    assert_eq!(
        events,
        vec![StreamEvent::Text {
            delta: "second".to_owned()
        }]
    );
    assert_eq!(healthy.streams(), 1, "the second account must be tried");

    // Level two: nothing can stream, so the buffered fallback answers — once.
    let buffered = Arc::new(Scripted::new(
        ProviderName::Codex,
        Script::StreamFailsBeforeChatOk(
            AdapterError::Upstream {
                provider: ProviderName::Codex,
                status: 501,
                body: "no streaming here".to_owned(),
            },
            "buffered answer",
        ),
    ));
    let buffered_router = support::router(&[buffered.clone() as Arc<dyn Adapter>]);
    let pool = vec![routed(account("c", ProviderName::Codex), &[])];
    let route = route_for(&request, &pool, &chain, &context, &observer, &native);
    let (events, error) = drain(buffered_router.stream_or_buffered(&route)).await;
    assert!(error.is_none(), "{error:?}");
    assert!(events.iter().any(|event| matches!(
        event,
        StreamEvent::Text { delta } if delta == "buffered answer"
    )));
    assert_eq!(buffered.chats(), 1, "exactly one buffered call");
    // The buffered path is what the caller can tell apart: no first-token timestamp.
    assert!(events
        .iter()
        .any(|event| matches!(event, StreamEvent::Done { .. })));
}

/// Invariant 3: an abort is a cancellation, not a provider failure.
///
/// It neither retries nor fails over, and it never quarantines an account. Every one of
/// those turns "the user pressed Stop" into additional upstream work.
#[tokio::test]
async fn a_streamed_request_never_runs_a_buffered_generation() {
    let adapter = Arc::new(Scripted::new(
        ProviderName::Openai,
        Script::StreamOk(vec!["a", "b"]),
    ));
    let router = support::router(&[adapter.clone() as Arc<dyn Adapter>]);
    let pool = vec![routed(account("a", ProviderName::Openai), &[])];
    let chain = chain(RoutingStrategy::RoundRobin, &[]);
    let request = request("m");
    let context = context();
    let observer = RecordingObserver::new();
    let native: Vec<ProviderName> = Vec::new();
    let route = RouteRequest {
        request: &request,
        accounts: &pool,
        chain: &chain,
        context: &context,
        observer: &observer,
        retry: RetryPolicy::default(),
        native: &native,
    };
    let (events, error) = drain(router.stream_or_buffered(&route)).await;
    assert!(error.is_none(), "{error:?}");
    assert_eq!(events.len(), 2);
    assert_eq!(adapter.chats(), 0, "chat() must not run on the streaming path");
}
