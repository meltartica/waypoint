//! The built model catalogue, held for `MODEL_CATALOG_TTL_MS`.
//!
//! `GET /v1/models` is unauthenticated and rebuilt the whole listing from `accounts` and
//! the catalogue builder on every request. Measured on this host at 100 concurrent
//! callers: 2,233 rps and 46% Postgres CPU for this port, against 2,923 rps and 36% for the
//! TypeScript gateway, whose listing comes out of the ten-second cache in
//! `apps/api/src/services/model-catalog.ts`. This module is the port of that cache. It
//! lives here, not in `wp_admin::catalog`, because a pure builder cannot hold one.
//!
//! Invariants:
//!
//! - **One build at a time.** The slot's lock is held across the build, so a cold cache
//!   behind N concurrent callers costs one rebuild and N waits, never N rebuilds. That is
//!   the TypeScript `inFlight` map without the map.
//! - **`MODEL_CATALOG_TTL_MS=0` disables it**, the same variable the TypeScript gateway
//!   reads, and every call then rebuilds.
//! - **No explicit invalidation.** `shortcut: TTL only, upgrade when a dashboard write must
//!   be visible in under ten seconds.` The TypeScript bound is the same: every replica
//!   caches independently, and the TTL is what bounds staleness.

use std::future::Future;
use std::sync::Arc;
use std::time::{Duration, Instant};

use bytes::Bytes;
use serde_json::Value;
use tokio::sync::Mutex;
use wp_admin::catalog::aliases::ModelAlias;
use wp_admin::catalog::{AccountModelList, ModelCatalog};

/// The environment variable, the same one the TypeScript gateway reads.
pub const TTL_ENV: &str = "MODEL_CATALOG_TTL_MS";

/// Ten seconds: long enough to absorb a burst, short enough that a sync is not hidden.
pub const DEFAULT_TTL_MS: u64 = 10_000;

/// What the public listings serve: the catalogue, unnamed claims, accounts and aliases.
///
/// Every half comes from one pool/settings read, so the four surfaces share one snapshot
/// and a warm cache answers without touching either source.
pub struct CatalogListing {
    /// Every model this gateway advertises, built from the active accounts.
    pub catalog: ModelCatalog,
    /// Entries for ids an active account claims that no catalogue entry covers.
    pub claimed: Vec<Value>,
    /// Active accounts' provider and claimed model ids, as the pool returned them.
    pub accounts: Vec<AccountModelList>,
    /// Parsed aliases, so a listing request does not read `system_settings` itself.
    pub aliases: Vec<ModelAlias>,
    /// Pre-serialized `/v1/models` body, cloned by ref-count (no per-request JSON build).
    pub openai_body: Bytes,
    /// Weak validator over that body; gzip/br keep the same ETag semantics.
    pub openai_etag: Arc<str>,
    /// `Cache-Control` matching this cache TTL (`no-store` when it is disabled).
    pub cache_control: Arc<str>,
}

/// The TTL the routes use; `0` disables caching.
pub fn ttl_from_env() -> u64 {
    std::env::var(TTL_ENV)
        .ok()
        .and_then(|raw| raw.parse::<u64>().ok())
        .unwrap_or(DEFAULT_TTL_MS)
}

/// Shared response caching hint derived from the actual catalog TTL.
pub fn cache_control_for(ttl_ms: u64) -> String {
    if ttl_ms == 0 {
        return "no-store".to_owned();
    }
    format!(
        "public, max-age={}, stale-while-revalidate=60, stale-if-error=60",
        (ttl_ms / 1000).max(1)
    )
}

/// One listing and the moment it was built.
pub struct CatalogCache {
    ttl: Duration,
    slot: Mutex<Option<(Instant, Arc<CatalogListing>)>>,
}

impl CatalogCache {
    /// A cache that holds one listing for `ttl_ms`; `0` rebuilds on every call.
    pub fn new(ttl_ms: u64) -> Self {
        Self {
            ttl: Duration::from_millis(ttl_ms),
            slot: Mutex::new(None),
        }
    }

    /// The listing, rebuilt only once the held one is older than the TTL.
    pub async fn listing<F>(&self, build: F) -> Arc<CatalogListing>
    where
        F: Future<Output = CatalogListing>,
    {
        let mut slot = self.slot.lock().await;
        if let Some((built, cached)) = slot.as_ref() {
            if !self.ttl.is_zero() && built.elapsed() < self.ttl {
                return cached.clone();
            }
        }
        let listing = Arc::new(build.await);
        *slot = Some((Instant::now(), listing.clone()));
        listing
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering};

    fn listing() -> CatalogListing {
        CatalogListing {
            catalog: ModelCatalog::default(),
            claimed: Vec::new(),
            accounts: Vec::new(),
            aliases: Vec::new(),
            openai_body: Bytes::new(),
            openai_etag: Arc::from(""),
            cache_control: Arc::from(""),
        }
    }

    /// The measured regression: a burst must not cost one rebuild per caller.
    #[tokio::test]
    async fn a_burst_shares_one_build() {
        let cache = Arc::new(CatalogCache::new(DEFAULT_TTL_MS));
        let builds = Arc::new(AtomicUsize::new(0));
        let build = |builds: Arc<AtomicUsize>| async move {
            builds.fetch_add(1, Ordering::SeqCst);
            tokio::time::sleep(Duration::from_millis(10)).await;
            listing()
        };
        let (first, second) = tokio::join!(
            cache.listing(build(builds.clone())),
            cache.listing(build(builds.clone()))
        );
        assert_eq!(builds.load(Ordering::SeqCst), 1, "one build, both callers");
        assert!(Arc::ptr_eq(&first, &second), "both callers see the same value");
    }

    /// A stale slot is rebuilt, so a model added or disabled shows up within the TTL.
    #[tokio::test]
    async fn an_expired_slot_is_rebuilt() {
        let cache = CatalogCache::new(10);
        let builds = AtomicUsize::new(0);
        let mut seen = Vec::new();
        for _ in 0..2 {
            let builds = &builds;
            seen.push(
                cache
                    .listing(async move {
                        builds.fetch_add(1, Ordering::SeqCst);
                        listing()
                    })
                    .await,
            );
            tokio::time::sleep(Duration::from_millis(25)).await;
        }
        assert_eq!(builds.load(Ordering::SeqCst), 2, "each call past the TTL rebuilds");
        assert!(!Arc::ptr_eq(&seen[0], &seen[1]), "the second is a fresh listing");
    }

    /// `0` is the off switch the TypeScript gateway has, and it must stay one.
    #[tokio::test]
    async fn a_zero_ttl_never_caches() {
        let cache = CatalogCache::new(0);
        let builds = AtomicUsize::new(0);
        for _ in 0..2 {
            let builds = &builds;
            cache
                .listing(async move {
                    builds.fetch_add(1, Ordering::SeqCst);
                    listing()
                })
                .await;
        }
        assert_eq!(builds.load(Ordering::SeqCst), 2);
    }
}
