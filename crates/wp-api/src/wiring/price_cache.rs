//! The price snapshot, held for a bounded TTL so a request costs no price query.
//!
//! `wp_admin::pricing::price_for` resolves a model against rows and is pure; the only
//! cost is loading `model_prices`. A request path that loaded the whole table per turn
//! would pay one full scan for every generation, so the rows live in one shared slot.
//! A price sync ([`crate::jobs::prices`] or `POST /prices/sync`) must call
//! [`PriceCache::invalidate`] so the newly written prices are visible immediately.
//!
//! The TTL mirrors the catalogue cache's ten seconds: long enough to absorb a burst,
//! short enough that a write from another replica is not hidden for long.

use std::sync::Arc;
use std::time::{Duration, Instant};

use futures::future::BoxFuture;
use sqlx::PgPool;
use tokio::sync::Mutex;

use wp_admin::pricing::{price_for, PriceRow};
use wp_types::ProviderName;

/// Ten seconds, matching the catalogue cache default.
pub const DEFAULT_TTL_MS: u64 = 10_000;

/// Where a fresh price table comes from. Injected so a test states the rows instead of
/// owning a database.
pub trait PriceLoader: Send + Sync {
    /// Load every stored price row for the snapshot.
    fn rows<'a>(&'a self) -> BoxFuture<'a, Result<Vec<PriceRow>, String>>;
}

struct PgPriceLoader {
    pool: PgPool,
}

impl PriceLoader for PgPriceLoader {
    fn rows<'a>(&'a self) -> BoxFuture<'a, Result<Vec<PriceRow>, String>> {
        Box::pin(async move { crate::wiring::price_store::load(&self.pool).await })
    }
}

struct FixedPriceLoader(Vec<PriceRow>);

impl PriceLoader for FixedPriceLoader {
    fn rows<'a>(&'a self) -> BoxFuture<'a, Result<Vec<PriceRow>, String>> {
        let rows = self.0.clone();
        Box::pin(async move { Ok(rows) })
    }
}

/// One cached snapshot shared through `AppState`.
pub struct PriceCache {
    ttl_ms: u64,
    loader: Arc<dyn PriceLoader>,
    slot: Mutex<Option<(Instant, Arc<Vec<PriceRow>>)>>,
}

impl PriceCache {
    /// A cache backed by `loader`, with a TTL in milliseconds; `0` reloads every call.
    pub fn new(loader: Arc<dyn PriceLoader>, ttl_ms: u64) -> Self {
        Self {
            ttl_ms,
            loader,
            slot: Mutex::new(None),
        }
    }

    /// The production cache over `model_prices`.
    pub fn from_pool(pool: PgPool) -> Self {
        Self::new(Arc::new(PgPriceLoader { pool }), DEFAULT_TTL_MS)
    }

    /// A test/harness cache over fixed rows; it never touches a database.
    pub fn seeded(rows: Vec<PriceRow>) -> Self {
        Self::new(Arc::new(FixedPriceLoader(rows)), 0)
    }

    async fn snapshot(&self) -> Result<Arc<Vec<PriceRow>>, String> {
        let mut slot = self.slot.lock().await;
        if self.ttl_ms > 0 {
            if let Some((at, rows)) = slot.as_ref() {
                if at.elapsed() < Duration::from_millis(self.ttl_ms) {
                    return Ok(rows.clone());
                }
            }
        }
        let rows = Arc::new(self.loader.rows().await?);
        *slot = Some((Instant::now(), rows.clone()));
        Ok(rows)
    }

    /// Every cached price row, the same snapshot [`lookup`](Self::lookup) resolves against.
    /// Shared, so a dashboard page that reads the whole table pays one load per TTL.
    pub async fn rows(&self) -> Result<Arc<Vec<PriceRow>>, String> {
        self.snapshot().await
    }

    /// Resolve the billing price for one `(provider, model)` pair from the snapshot.
    pub async fn lookup(
        &self,
        provider: ProviderName,
        model: &str,
    ) -> Result<Option<PriceRow>, String> {
        let rows = self.rows().await?;
        Ok(price_for(&rows, provider, model).cloned())
    }

    /// Drop the snapshot. Called after any write to `model_prices`.
    pub async fn invalidate(&self) {
        *self.slot.lock().await = None;
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering};

    use wp_admin::pricing::{compute_cost, Cost, UsageCounters};

    struct CountingLoader {
        rows: Vec<PriceRow>,
        calls: AtomicUsize,
    }

    impl PriceLoader for CountingLoader {
        fn rows<'a>(&'a self) -> BoxFuture<'a, Result<Vec<PriceRow>, String>> {
            self.calls.fetch_add(1, Ordering::SeqCst);
            let rows = self.rows.clone();
            Box::pin(async move { Ok(rows) })
        }
    }

    fn price() -> PriceRow {
        PriceRow::priced("openai", "gpt-4o", "GPT-4o", 2.5, 10.0).with_cache_prices(1.25, 5.0)
    }

    #[tokio::test]
    async fn a_price_is_found_by_billing_provider_and_bare_model() {
        let cache = PriceCache::seeded(vec![
            price(),
            PriceRow::priced("openai", "gpt-free", "Free", 0.0, 0.0),
        ]);
        assert_eq!(cache.lookup(ProviderName::Openai, "gpt-4o").await.unwrap(), Some(price()));
        assert_eq!(
            cache.lookup(ProviderName::Openai, "vendor/gpt-4o").await.unwrap(),
            Some(price())
        );
        assert!(cache.lookup(ProviderName::Openai, "absent").await.unwrap().is_none());
        assert!(cache.lookup(ProviderName::Mistral, "gpt-4o").await.unwrap().is_none());
        let free = cache.lookup(ProviderName::Openai, "gpt-free").await.unwrap().unwrap();
        let cost = compute_cost(Some(&free), ProviderName::Openai, &UsageCounters::new(10, 5));
        assert_eq!(cost, Cost { cost: 0.0, unpriced: false });
    }

    #[tokio::test]
    async fn the_snapshot_is_cached_until_invalidated_or_expired() {
        let loader = Arc::new(CountingLoader { rows: vec![price()], calls: AtomicUsize::new(0) });
        let cache = PriceCache::new(loader.clone(), 60_000);
        assert!(cache.lookup(ProviderName::Openai, "gpt-4o").await.unwrap().is_some());
        assert!(cache.lookup(ProviderName::Openai, "gpt-4o").await.unwrap().is_some());
        assert_eq!(loader.calls.load(Ordering::SeqCst), 1);
        cache.invalidate().await;
        assert!(cache.lookup(ProviderName::Openai, "gpt-4o").await.unwrap().is_some());
        assert_eq!(loader.calls.load(Ordering::SeqCst), 2);

        let zero_ttl = PriceCache::new(loader.clone(), 0);
        assert!(zero_ttl.lookup(ProviderName::Openai, "gpt-4o").await.unwrap().is_some());
        assert!(zero_ttl.lookup(ProviderName::Openai, "gpt-4o").await.unwrap().is_some());
        assert_eq!(loader.calls.load(Ordering::SeqCst), 4);
    }
}
