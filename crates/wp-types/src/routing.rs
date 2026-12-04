//! Routing policy shapes.
//!
//! Two invariants are encoded here rather than in prose, because both were
//! violated by well-intentioned fixes:
//!
//! - **`priority` is opt-in; the default is `round_robin`.** Real data is mixed
//!   (dialog-edited accounts carry `priority: 1` from a field default, untouched
//!   ones `0`), so defaulting to `priority` quietly reorders production traffic.
//!   Making something configurable must not change what it does, which is why
//!   [`RoutingStrategy::default`] is `RoundRobin` and not `Priority`.
//! - **A strategy filters, it never reorders ad hoc.** `order_accounts` under
//!   round-robin rotates by a cursor, so an account hoisted to the front lands at
//!   the back on most calls. Filtering is rotation-invariant; ordering is not.

use crate::provider::ProviderName;
use serde::{Deserialize, Serialize};

/// How accounts in a capable pool are ordered.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RoutingStrategy {
    /// Rotate by a cursor. The default, and the behaviour every existing
    /// deployment already has.
    #[default]
    RoundRobin,
    /// Honour `Account.priority` groups. Opt-in.
    Priority,
    /// Weighted random.
    Weighted,
    /// Cheapest price first.
    CostOptimized,
    /// Fastest recent latency first.
    LatencyOptimized,
}

/// A caller-supplied preference: a strategy plus an optional provider allow-list.
///
/// `providers` is a **filter with no fallback**. A provider-named task routes only
/// through that provider: "run this on Anthropic" must fail loudly rather than
/// quietly landing somewhere else.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FallbackChain {
    /// How to order what survives the filter.
    pub strategy: RoutingStrategy,
    /// Providers allowed for this request. Empty means all.
    pub providers: Vec<ProviderName>,
}

impl FallbackChain {
    /// True when `provider` may serve this request.
    ///
    /// An empty list means "any", which is why this is a method and not a direct
    /// `contains` call: `contains` on an empty slice says no to everything, and
    /// that inversion empties the account pool for every request that does not
    /// name a provider.
    pub fn allows(&self, provider: ProviderName) -> bool {
        self.providers.is_empty() || self.providers.contains(&provider)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_default_does_not_reorder_production_traffic() {
        assert_eq!(RoutingStrategy::default(), RoutingStrategy::RoundRobin);
    }

    #[test]
    fn an_empty_provider_list_means_any_provider() {
        let chain = FallbackChain { strategy: RoutingStrategy::RoundRobin, providers: vec![] };
        assert!(chain.allows(ProviderName::Codex));
    }

    #[test]
    fn a_named_provider_admits_only_itself() {
        let chain = FallbackChain {
            strategy: RoutingStrategy::RoundRobin,
            providers: vec![ProviderName::Anthropic],
        };
        assert!(chain.allows(ProviderName::Anthropic));
        assert!(!chain.allows(ProviderName::Openai));
    }
}
