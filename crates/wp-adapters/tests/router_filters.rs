//! Router invariants about WHICH accounts may serve, and in what order.
//!
//! Invariant 1 (`capable_accounts` is a rotation-invariant filter), 4 (`auto_resolve` is
//! priority levels), 5 (`priority` is opt-in) and 6 (a provider-named task has no fallback).
//! The streaming and cancellation invariants are in `router_streams.rs` and
//! `router_abort.rs`.

mod support;

use std::sync::Arc;

use support::{account, context, request, routed, RecordingObserver, Script, Scripted};

use wp_adapters::{
    capable_accounts, order_accounts, plan_with_native, Adapter, Cursors, ProviderName,
    RetryPolicy, RouteError, RouteRequest, RoutingAccount,
};
use wp_types::{FallbackChain as Chain, RoutingStrategy};
fn chain(strategy: RoutingStrategy, providers: &[ProviderName]) -> Chain {
    Chain {
        strategy,
        providers: providers.to_vec(),
    }
}

fn ids(accounts: &[RoutingAccount]) -> Vec<String> {
    accounts
        .iter()
        .map(|routed| routed.account.id.clone())
        .collect()
}
/// Invariant 1: `capable_accounts` is a rotation-invariant FILTER, never a reorder.
///
/// Without it a request paid for every wrong provider first: measured codex 400 →
/// opencode_zen 403 → mistral 400 → groq 404, with backoff, was ~10s before the working
/// provider was contacted, and because the delay precedes the stream opening it read as
/// "thinking only appears when the reply is done".
#[test]
fn capable_accounts_is_a_rotation_invariant_filter() {
    let pool = vec![
        routed(account("a", ProviderName::Openai), &["gpt-4o"]),
        routed(account("b", ProviderName::Codex), &[]),
        routed(account("c", ProviderName::Anthropic), &["gpt-4o"]),
    ];

    // 1. An account that does not claim the model is excluded.
    assert_eq!(
        ids(&capable_accounts(&pool, "gpt-4o")),
        vec!["a".to_owned(), "c".to_owned()]
    );

    // 2. When NO account claims it, the full pool comes back — never an empty one, or
    //    an unsynced model would route nowhere at all.
    let unclaimed = capable_accounts(&pool, "brand-new-model");
    assert_eq!(unclaimed.len(), pool.len());
    assert_eq!(ids(&unclaimed), vec!["a", "b", "c"]);

    // 3. The relative order of survivors is unchanged, at every rotation: that is what
    //    makes the filter safe under `round_robin`, which rotates the pool by a cursor.
    for shift in 0..pool.len() {
        let rotated: Vec<RoutingAccount> = pool
            .iter()
            .cycle()
            .skip(shift)
            .take(pool.len())
            .cloned()
            .collect();
        let expected: Vec<String> = rotated
            .iter()
            .filter(|routed| routed.claims("gpt-4o"))
            .map(|routed| routed.account.id.clone())
            .collect();
        assert_eq!(
            ids(&capable_accounts(&rotated, "gpt-4o")),
            expected,
            "rotation {shift} changed the survivors' order"
        );
    }
}

/// Invariant 2, first half: a stream that already yielded one chunk must NOT be retried
/// or failed over.
///
/// Regenerating from the top sends the caller the opening of the reply twice: two
/// unrelated generations stitched into one transcript.
#[test]
fn auto_resolve_is_expressed_as_priority_levels() {
    let pool = vec![
        routed(account("a", ProviderName::GithubCopilot), &[]),
        routed(account("b", ProviderName::Openai), &[]),
    ];

    // Half one: mixed pool → levels assigned, array order untouched, strategy becomes
    // `priority` because `round_robin` would ignore the levels entirely.
    let plan = plan_with_native(
        pool.clone(),
        &[ProviderName::Openai],
        RoutingStrategy::RoundRobin,
    );
    assert_eq!(plan.strategy, RoutingStrategy::Priority);
    assert_eq!(
        ids(&plan.accounts),
        vec!["a", "b"],
        "levels, not array order"
    );
    assert_eq!(plan.accounts[0].account.priority, Some(2000));
    assert_eq!(plan.accounts[1].account.priority, Some(1000));
    // And the level really decides: the native account comes first afterwards.
    let ordered = order_accounts(&plan.accounts, plan.strategy, &Cursors::new());
    assert_eq!(ordered[0].account.id, "b");

    // Half two: no native member, or every member native → nothing fires.
    let foreign = plan_with_native(
        vec![routed(account("c", ProviderName::Codex), &[])],
        &[ProviderName::Openai],
        RoutingStrategy::RoundRobin,
    );
    assert_eq!(foreign.strategy, RoutingStrategy::RoundRobin);
    assert!(foreign.accounts[0].account.priority.is_none());
    let all_native = plan_with_native(
        vec![
            routed(account("d", ProviderName::Openai), &[]),
            routed(account("e", ProviderName::Openai), &[]),
        ],
        &[ProviderName::Openai],
        RoutingStrategy::RoundRobin,
    );
    assert_eq!(all_native.strategy, RoutingStrategy::RoundRobin);
    assert!(all_native
        .accounts
        .iter()
        .all(|routed| routed.account.priority.is_none()));
}

/// Invariant 5: `priority` is opt-in; the default is `round_robin`.
///
/// Real data is mixed — accounts edited through a dialog carry `priority: 1` from a field
/// default, untouched ones `0` — so defaulting to `priority` would have quietly
/// reordered production traffic. Making something configurable must not change what it
/// does.
#[test]
fn a_pool_of_mixed_priorities_still_rotates_under_the_default_strategy() {
    assert_eq!(RoutingStrategy::default(), RoutingStrategy::RoundRobin);
    let mut high = account("high", ProviderName::Openai);
    high.priority = Some(1);
    let mut low = account("low", ProviderName::Codex);
    low.priority = Some(9);
    let mut defaulted = account("defaulted", ProviderName::Anthropic);
    defaulted.priority = None;
    let pool = vec![
        routed(high, &[]),
        routed(low, &[]),
        routed(defaulted, &[]),
    ];

    let cursors = Cursors::new();
    let first = ids(&order_accounts(&pool, RoutingStrategy::default(), &cursors));
    let second = ids(&order_accounts(&pool, RoutingStrategy::default(), &cursors));
    let third = ids(&order_accounts(&pool, RoutingStrategy::default(), &cursors));

    // Rotation, not a priority sort: the priority-1 account is not pinned to the front.
    assert_eq!(first, vec!["high", "low", "defaulted"]);
    assert_eq!(second, vec!["low", "defaulted", "high"]);
    assert_eq!(third, vec!["defaulted", "high", "low"]);
    assert_ne!(first, second, "the default must rotate");
}

/// Invariant 6: a provider-named task routes only through that provider, with no
/// fallback. "Run this on Anthropic" must fail loudly.
#[tokio::test]
async fn a_provider_named_task_routes_only_through_that_provider() {
    let codex = Arc::new(Scripted::new(
        ProviderName::Codex,
        Script::ChatOk("codex answered"),
    ));
    let anthropic = Arc::new(Scripted::new(
        ProviderName::Anthropic,
        Script::ChatOk("anthropic answered"),
    ));
    let router = support::router(&[
        codex.clone() as Arc<dyn Adapter>,
        anthropic.clone() as Arc<dyn Adapter>,
    ]);
    let pool = vec![
        routed(account("a", ProviderName::Codex), &[]),
        routed(account("b", ProviderName::Anthropic), &[]),
    ];
    let chain = chain(RoutingStrategy::RoundRobin, &[ProviderName::Anthropic]);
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
    let outcome = router.route(&route).await.expect("anthropic serves it");
    assert_eq!(outcome.response.content, "anthropic answered");
    assert_eq!(codex.chats(), 0, "another provider must never be contacted");
    assert_eq!(observer.attempts(), vec!["b".to_owned()]);

    // Second half: the named provider is absent, so the request FAILS rather than
    // quietly landing somewhere else. An emptied pool is an error, never a widening.
    let pool = vec![routed(account("a", ProviderName::Codex), &[])];
    let route = RouteRequest {
        request: &request,
        accounts: &pool,
        chain: &chain,
        context: &context,
        observer: &observer,
        retry: RetryPolicy::none(),
        native: &native,
    };
    let outcome = router.route(&route).await;
    assert!(
        matches!(outcome, Err(RouteError::ConnectionNotAllowed { .. })),
        "{outcome:?}"
    );
    assert_eq!(codex.chats(), 0, "the wrong provider must not be contacted");
}

/// The rule the two stream paths exist for: branching happens on `stream` BEFORE any
/// provider is called, so a streamed request never runs a silent full generation first.
#[test]
fn the_provider_filter_refuses_before_any_ordering() {
    use wp_adapters::router::order::filter_providers;
    let pool = vec![routed(account("a", ProviderName::Codex), &[])];
    let allowed = chain(RoutingStrategy::RoundRobin, &[ProviderName::Codex]);
    assert_eq!(filter_providers(&pool, &allowed).unwrap().len(), 1);
    let forbidden = chain(RoutingStrategy::RoundRobin, &[ProviderName::Anthropic]);
    assert!(filter_providers(&pool, &forbidden).is_err());
    // An empty list means "any", not "none": the inversion would empty every pool for
    // requests that do not name a provider.
    let any = chain(RoutingStrategy::RoundRobin, &[]);
    assert_eq!(filter_providers(&pool, &any).unwrap().len(), 1);
}

