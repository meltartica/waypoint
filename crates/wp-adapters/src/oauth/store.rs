//! Where a minted short-lived token lives between requests.
//!
//! ## The problem this solves
//!
//! Copilot's inference credential is minted from the GitHub token and expires
//! within the hour. The TS adapter re-minted it on **every** request, and its own
//! comment says why: "there is nowhere on `Account` to cache that second token".
//! That is a real cost (an extra GitHub round trip in front of every generation,
//! serialized before the provider is even contacted) and a real correctness risk
//! (a token that goes stale between requests is served anyway).
//!
//! So the cache exists, but it is behind [`TokenStore`] rather than implied: the
//! adapter still mints on a miss, and a test substitutes a store that always misses
//! to prove the minted token — not the GitHub one — is what the request carries.
//!
//! ## What is NOT stored here
//!
//! Anything durable. This is an in-process, TTL-bounded cache; the durable
//! credential is the account row, which belongs to `wp-db` and is deliberately not
//! a dependency of this crate.

use std::collections::HashMap;
use std::sync::Mutex;

use wp_types::ProviderName;

/// A minted, short-lived inference token.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MintedToken {
    /// The credential itself.
    pub token: String,
    /// Unix seconds, when the provider said. `None` means "unknown", which is
    /// treated as live until the process restarts rather than as expired.
    pub expires_at: Option<i64>,
}

impl MintedToken {
    /// Build one.
    pub fn new(token: impl Into<String>, expires_at: Option<i64>) -> Self {
        Self {
            token: token.into(),
            expires_at,
        }
    }

    /// True when the token may still be used at `now` (Unix seconds).
    ///
    /// A token expiring exactly now is treated as expired: the request it would
    /// authenticate is about to cross the boundary anyway.
    pub fn is_live(&self, now: i64) -> bool {
        match self.expires_at {
            Some(expires_at) => expires_at > now,
            None => true,
        }
    }

    /// Seconds until expiry, saturating at zero.
    pub fn remaining_secs(&self, now: i64) -> i64 {
        self.expires_at.map_or(0, |expires_at| expires_at.saturating_sub(now))
    }
}

/// Where minted tokens are cached.
pub trait TokenStore: Send + Sync {
    /// A live token for this account, if one is cached.
    fn minted(&self, provider: ProviderName, account_id: &str, now: i64) -> Option<MintedToken>;

    /// Remember a token. An already-expired token is not stored: caching a dead
    /// credential turns one failed mint into a permanent one.
    fn remember(&self, provider: ProviderName, account_id: &str, token: MintedToken, now: i64);
}

/// The in-process store.
#[derive(Debug, Default)]
pub struct MemoryTokenStore {
    entries: Mutex<HashMap<(ProviderName, String), MintedToken>>,
}

impl MemoryTokenStore {
    /// An empty store.
    pub fn new() -> Self {
        Self::default()
    }

    /// Drop every cached token. Called on a credential rotation, because the old
    /// token outlives the account row it was minted for.
    pub fn clear(&self) {
        if let Ok(mut entries) = self.entries.lock() {
            entries.clear();
        }
    }
}

impl TokenStore for MemoryTokenStore {
    fn minted(&self, provider: ProviderName, account_id: &str, now: i64) -> Option<MintedToken> {
        let entries = self.entries.lock().ok()?;
        let token = entries.get(&(provider, account_id.to_owned()))?;
        token.is_live(now).then(|| token.clone())
    }

    fn remember(&self, provider: ProviderName, account_id: &str, token: MintedToken, now: i64) {
        if !token.is_live(now) {
            return;
        }
        if let Ok(mut entries) = self.entries.lock() {
            entries.insert((provider, account_id.to_owned()), token);
        }
    }
}

/// A store that never caches anything.
///
/// The TS behaviour exactly, and the one the tests use to prove a request carries a
/// freshly minted token rather than a remembered one.
#[derive(Debug, Default, Clone, Copy)]
pub struct NoTokenStore;

impl TokenStore for NoTokenStore {
    fn minted(&self, _provider: ProviderName, _account_id: &str, _now: i64) -> Option<MintedToken> {
        None
    }

    fn remember(&self, _provider: ProviderName, _account_id: &str, _token: MintedToken, _now: i64) {}
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_live_token_is_returned_and_an_expired_one_is_not() {
        let store = MemoryTokenStore::new();
        store.remember(
            ProviderName::GithubCopilot,
            "a1",
            MintedToken::new("tid=1", Some(1_000)),
            900,
        );
        assert_eq!(
            store.minted(ProviderName::GithubCopilot, "a1", 999).unwrap().token,
            "tid=1"
        );
        // Expiring exactly now counts as expired.
        assert!(store.minted(ProviderName::GithubCopilot, "a1", 1_000).is_none());
    }

    /// Caching an already-dead token would make one bad mint permanent.
    #[test]
    fn an_expired_token_is_not_remembered() {
        let store = MemoryTokenStore::new();
        store.remember(
            ProviderName::GithubCopilot,
            "a1",
            MintedToken::new("stale", Some(10)),
            20,
        );
        assert!(store.minted(ProviderName::GithubCopilot, "a1", 20).is_none());
    }
}
