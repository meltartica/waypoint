//! Narrow the routing pool to accounts that actually claim the model.
//!
//! Ported from `capableAccounts` in `apps/api/src/services/provider.ts`. This is the
//! single most expensive invariant in the gateway, and the reason is worth stating
//! precisely: the router walks accounts **in order** and only moves on when one
//! FAILS, so a model most accounts do not serve pays the full cost of every wrong
//! attempt first.
//!
//! Measured on a real request: codex 400 → opencode_zen 403 → mistral 400 → groq 404,
//! and with `maxRetries: 2` plus 500→1000ms backoff each, **~10 seconds before the
//! working provider was even contacted**. The stream itself was fine; the entire wait
//! happened before it started, which is why reasoning appeared to arrive only once the
//! reply had finished. Cutting it took first-token latency from 11.2s to 1.8s.
//!
//! ## Why this is a filter and never a reorder
//!
//! Hoisting the capable account to the front does **not** work here: [`crate::router::order_accounts`]
//! under `round_robin` rotates the array by a cursor, so a hoisted account lands at the
//! BACK on most calls and the penalty returns. A filtered pool is rotation-invariant —
//! rotating a one-element array is a no-op. Ordering is not.
//!
//! ## Why an unclaimed model still routes
//!
//! When nothing claims the model the FULL pool is used, so an unsynced or
//! freshly-added model routes exactly as it did before. The cost of the trade is that a
//! stale synced list could hide an account that would have worked; that surfaces as a
//! clear provider error rather than a wrong answer.

use wp_types::Account;

/// One account plus the model list it synced.
///
/// The list is not on [`Account`]: `wp-types` is the wire vocabulary and the synced
/// catalogue is a database concern. `wp-adapters` sits below `wp-db`, so it carries the
/// pair rather than depending upward.
#[derive(Debug, Clone, PartialEq)]
pub struct RoutingAccount {
    /// The credential and its endpoint.
    pub account: Account,
    /// The model ids this account last synced.
    pub models: Vec<String>,
}

impl RoutingAccount {
    /// Pair an account with its synced models.
    pub fn new(account: Account, models: Vec<String>) -> Self {
        Self { account, models }
    }

    /// Which provider this account belongs to.
    pub fn provider(&self) -> wp_types::ProviderName {
        self.account.provider
    }

    /// True when the account may be routed to at all.
    pub fn is_active(&self) -> bool {
        self.account.active
    }

    /// True when this account's synced list contains `model`.
    pub fn claims(&self, model: &str) -> bool {
        self.models.iter().any(|candidate| candidate == model)
    }
}

/// Narrow `accounts` to those that claim `model`, keeping their relative order.
///
/// Three outcomes, and the third is the one that is easy to get wrong:
///
/// - some claim it → those, in the order they arrived;
/// - none claim it → **the whole pool**, never an empty one;
/// - all claim it → the whole pool (nothing to log, nothing to drop).
pub fn capable_accounts(accounts: &[RoutingAccount], model: &str) -> Vec<RoutingAccount> {
    let capable: Vec<RoutingAccount> = accounts
        .iter()
        .filter(|account| account.claims(model))
        .cloned()
        .collect();
    if capable.is_empty() || capable.len() == accounts.len() {
        return accounts.to_vec();
    }
    tracing::debug!(
        model,
        capable = capable.len(),
        total = accounts.len(),
        "narrowed the pool to accounts that list the model"
    );
    capable
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::router::tests_support::routed;

    /// The survivors keep their relative order: rotating the input must rotate the
    /// output identically, which is what makes the filter safe under `round_robin`.
    #[test]
    fn filtering_preserves_relative_order() {
        let pool = vec![
            routed("a", wp_types::ProviderName::Openai, &["gpt-4o"]),
            routed("b", wp_types::ProviderName::Codex, &["other"]),
            routed("c", wp_types::ProviderName::Anthropic, &["gpt-4o"]),
        ];
        let survivors = capable_accounts(&pool, "gpt-4o");
        let ids: Vec<&str> = survivors
            .iter()
            .map(|routed| routed.account.id.as_str())
            .collect();
        assert_eq!(ids, vec!["a", "c"]);
        let rotated: Vec<RoutingAccount> = pool
            .iter()
            .skip(1)
            .chain(pool.iter().take(1))
            .cloned()
            .collect();
        let survivors = capable_accounts(&rotated, "gpt-4o");
        let ids: Vec<&str> = survivors
            .iter()
            .map(|routed| routed.account.id.as_str())
            .collect();
        assert_eq!(ids, vec!["c", "a"]);
    }
}
