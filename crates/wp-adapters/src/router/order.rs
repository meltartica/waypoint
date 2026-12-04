//! Ordering the pool: five strategies, one allow-list, and `auto_resolve`.
//!
//! Ported from `orderAccounts` (router.ts) and `planRouting` /
//! `assignPriorities` / `levelsFromValues` (routing.ts).
//!
//! ## Two rules that only make sense together
//!
//! - **A strategy filters, it never reorders ad hoc.** Under `round_robin` the pool is
//!   rotated by a cursor, so anything hoisted to the front lands at the back on most
//!   calls. A filter is rotation-invariant; an ad-hoc sort is not.
//! - **`auto_resolve` is expressed as `Account.priority` levels**, not as array order,
//!   because the router groups by priority and rotates only WITHIN a group. That is
//!   the one ordering the rotation cannot defeat, and it keeps the other providers as a
//!   fallback instead of dropping them. It fires only when the pool holds **both** a
//!   native and a non-native provider: if every account is non-native, prefering
//!   "native" reorders nothing and would only relabel the strategy.
//!
//! ## What is faithful to a placeholder
//!
//! `weighted` and `cost_optimized` are filters in the TS source — the real
//! implementations live in the routing settings, which assign priority levels and then
//! switch the strategy to `priority`. They are kept as filters here for the same
//! reason: inventing a sort the TS never had would change which account pays.

use std::collections::HashMap;
use std::sync::Mutex;

use wp_types::{FallbackChain, ProviderName, RoutingStrategy};

use super::capable::RoutingAccount;
use super::RouteError;

/// The priority level a native provider gets when `auto_resolve` fires.
///
/// A large offset keeps the native/non-native split above every cost or latency level:
/// a caller who asked for the model's own provider must not be quietly sent elsewhere
/// because another provider is a cent cheaper.
pub const NATIVE_PRIORITY: i32 = 1000;

/// The priority level a non-native provider gets when `auto_resolve` fires.
pub const NON_NATIVE_PRIORITY: i32 = 2000;

/// The round-robin cursors, one per priority level.
///
/// In memory and reset on restart, exactly as in TS: a cursor is a fairness hint, not
/// durable state, and persisting it would make a restart a routing decision.
#[derive(Debug, Default)]
pub struct Cursors(Mutex<HashMap<i32, usize>>);

impl Cursors {
    /// No cursor advanced yet.
    pub fn new() -> Self {
        Self::default()
    }

    /// The rotation offset for `level`, advancing the cursor.
    ///
    /// Returns 0 rather than panicking if the lock is poisoned: a routing cursor is not
    /// worth failing a request over, and a poisoned mutex here means another thread
    /// panicked while holding it — the request path should still work.
    pub fn next(&self, level: i32, len: usize) -> usize {
        if len == 0 {
            return 0;
        }
        let Ok(mut cursors) = self.0.lock() else {
            return 0;
        };
        let counter = cursors.entry(level).or_insert(0);
        let offset = *counter % len;
        *counter = counter.wrapping_add(1);
        offset
    }
}

/// The pool plus the strategy that expresses its order.
#[derive(Debug, Clone)]
pub struct RoutingPlan {
    /// The accounts, possibly with assigned priority levels.
    pub accounts: Vec<RoutingAccount>,
    /// The strategy the router should use.
    pub strategy: RoutingStrategy,
}

/// Apply the caller's provider allow-list.
///
/// A **filter with no fallback**: a provider-named task routes only through that
/// provider, and "run this on Anthropic" must fail loudly rather than quietly landing
/// somewhere else. An emptied pool is an error, never a silent widening — widening is
/// exactly what made the control decorative.
pub fn filter_providers(
    accounts: &[RoutingAccount],
    chain: &FallbackChain,
) -> Result<Vec<RoutingAccount>, RouteError> {
    if chain.providers.is_empty() {
        return Ok(accounts.to_vec());
    }
    let allowed: Vec<RoutingAccount> = accounts
        .iter()
        .filter(|account| chain.allows(account.account.provider))
        .cloned()
        .collect();
    if allowed.is_empty() {
        return Err(RouteError::ConnectionNotAllowed {
            requested: chain
                .providers
                .iter()
                .map(|provider| provider.as_str().to_owned())
                .collect::<Vec<_>>()
                .join(", "),
        });
    }
    Ok(allowed)
}

/// Express `auto_resolve` as priority levels, and decide the strategy.
///
/// `native` is the caller-level preference. The two halves of the invariant:
///
/// - a mixed pool gets `NATIVE_PRIORITY`/`NON_NATIVE_PRIORITY` levels and the strategy
///   becomes `priority` (the only strategy that honours them);
/// - a pool that is entirely native, or has no native member at all, is returned
///   **untouched** with the caller's strategy, because there is nothing to prefer.
pub fn plan_with_native(
    accounts: Vec<RoutingAccount>,
    native: &[ProviderName],
    strategy: RoutingStrategy,
) -> RoutingPlan {
    let prefer_native = !native.is_empty()
        && accounts
            .iter()
            .any(|account| native.contains(&account.account.provider))
        && accounts
            .iter()
            .any(|account| !native.contains(&account.account.provider));
    if !prefer_native {
        return RoutingPlan {
            accounts,
            strategy,
        };
    }
    let accounts = accounts
        .into_iter()
        .map(|mut routed| {
            let base = routed.account.priority.unwrap_or(0);
            routed.account.priority = Some(if native.contains(&routed.account.provider) {
                NATIVE_PRIORITY + base
            } else {
                NON_NATIVE_PRIORITY + base
            });
            routed
        })
        .collect();
    RoutingPlan {
        accounts,
        // The rotation ignores priority entirely, so a native preference expressed as a
        // level is unreachable under `round_robin`.
        strategy: RoutingStrategy::Priority,
    }
}

/// Order the pool by `strategy`.
///
/// Inactive accounts are dropped first, in every strategy: a disabled account is not a
/// candidate, and letting one through "because priority said so" is how a benched
/// credential keeps getting billed.
pub fn order_accounts(
    accounts: &[RoutingAccount],
    strategy: RoutingStrategy,
    cursors: &Cursors,
) -> Vec<RoutingAccount> {
    let active: Vec<RoutingAccount> = accounts
        .iter()
        .filter(|account| account.is_active())
        .cloned()
        .collect();
    if active.is_empty() {
        return active;
    }
    match strategy {
        RoutingStrategy::RoundRobin => {
            let offset = cursors.next(0, active.len());
            rotate(active, offset)
        }
        RoutingStrategy::Priority => order_by_priority(active, cursors),
        RoutingStrategy::LatencyOptimized => {
            // Most recently used first, which the TS source used as a latency proxy.
            let mut ordered = active;
            ordered.sort_by(|left, right| {
                right
                    .account
                    .last_used_at
                    .cmp(&left.account.last_used_at)
            });
            ordered
        }
        // Placeholders in the TS source: the ordering is expressed through assigned
        // priority levels and the `priority` strategy, so these only filter.
        RoutingStrategy::Weighted | RoutingStrategy::CostOptimized => active,
    }
}

/// Group by priority, ascending, rotating **within** each group.
///
/// Rotating within a group is what keeps the load spread: two accounts at the same
/// level are used alternately rather than one being pinned.
fn order_by_priority(accounts: Vec<RoutingAccount>, cursors: &Cursors) -> Vec<RoutingAccount> {
    let mut levels: Vec<i32> = accounts
        .iter()
        .map(|account| account.account.priority.unwrap_or(0))
        .collect();
    levels.sort_unstable();
    levels.dedup();
    let mut ordered = Vec::with_capacity(accounts.len());
    for level in levels {
        let bucket: Vec<RoutingAccount> = accounts
            .iter()
            .filter(|account| account.account.priority.unwrap_or(0) == level)
            .cloned()
            .collect();
        if bucket.len() <= 1 {
            ordered.extend(bucket);
            continue;
        }
        ordered.extend(rotate(bucket, cursors.next(level, usize::MAX)));
    }
    ordered
}

/// Rotate by `offset % len`, from a cursor that may be larger than the list.
fn rotate(mut accounts: Vec<RoutingAccount>, offset: usize) -> Vec<RoutingAccount> {
    let len = accounts.len();
    if len <= 1 {
        return accounts;
    }
    let offset = offset % len;
    accounts.rotate_left(offset);
    accounts
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::router::tests_support::account;

    /// The default must not reorder production traffic; the TS `RoutingStrategy` and
    /// the router settings both defaulted to round-robin for exactly this reason.
    #[test]
    fn the_strategy_default_is_round_robin() {
        assert_eq!(RoutingStrategy::default(), RoutingStrategy::RoundRobin);
    }

    /// A pool with no native member, or one that is entirely native, is untouched: the
    /// preference has nothing to choose between, and relabelling the strategy would
    /// change behaviour for everyone.
    #[test]
    fn auto_resolve_without_a_mixed_pool_changes_nothing() {
        let all_native = vec![
            RoutingAccount::new(account("a", ProviderName::Openai), vec![]),
            RoutingAccount::new(account("b", ProviderName::Openai), vec![]),
        ];
        let plan = plan_with_native(all_native, &[ProviderName::Openai], RoutingStrategy::RoundRobin);
        assert_eq!(plan.strategy, RoutingStrategy::RoundRobin);
        assert!(plan.accounts.iter().all(|routed| routed.account.priority.is_none()));
    }

    /// With both kinds present it fires, and it fires by LEVEL rather than by moving
    /// anything: the array order is unchanged.
    #[test]
    fn auto_resolve_on_a_mixed_pool_assigns_levels_without_reordering() {
        let pool = vec![
            RoutingAccount::new(account("a", ProviderName::GithubCopilot), vec![]),
            RoutingAccount::new(account("b", ProviderName::Openai), vec![]),
        ];
        let plan = plan_with_native(pool, &[ProviderName::Openai], RoutingStrategy::RoundRobin);
        assert_eq!(plan.strategy, RoutingStrategy::Priority);
        assert_eq!(plan.accounts[0].account.priority, Some(NON_NATIVE_PRIORITY));
        assert_eq!(plan.accounts[1].account.priority, Some(NATIVE_PRIORITY));
        let ids: Vec<&str> = plan.accounts.iter().map(|r| r.account.id.as_str()).collect();
        assert_eq!(ids, vec!["a", "b"], "the array order must be untouched");
    }
}
