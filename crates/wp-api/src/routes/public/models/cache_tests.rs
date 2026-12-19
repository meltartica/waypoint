//! The public listings share one cached snapshot: accounts and aliases.
//!
//! These prove the cache is actually read by all four unauthenticated surfaces and that a
//! warm request never re-queries the account pool or `system_settings`.

use std::collections::BTreeMap;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};

use axum::http::StatusCode;
use futures::future::BoxFuture;
use serde_json::{json, Value};

use crate::routes::public::harness::{account, app, get, post, seams, send};
use crate::routes::public::seams::{Seams, Settings};
use crate::wiring::routing::AccountPool;

use super::SETTING_KEY;

struct CountingPool {
    reads: Arc<AtomicUsize>,
}

impl AccountPool for CountingPool {
    fn accounts<'a>(
        &'a self,
        _tenant: Option<&'a str>,
    ) -> BoxFuture<'a, Vec<wp_adapters::RoutingAccount>> {
        self.reads.fetch_add(1, Ordering::SeqCst);
        Box::pin(async { vec![account("gpt-4o")] })
    }
}

struct CountingSettings {
    rows: Mutex<BTreeMap<String, Value>>,
    reads: Arc<AtomicUsize>,
}

impl Settings for CountingSettings {
    fn rows(&self) -> BoxFuture<'_, Option<BTreeMap<String, Value>>> {
        self.reads.fetch_add(1, Ordering::SeqCst);
        let rows = self.rows.lock().expect("settings lock").clone();
        Box::pin(async move { Some(rows) })
    }

    fn write(&self, _pairs: Vec<(String, Value)>) -> BoxFuture<'_, bool> {
        Box::pin(async { true })
    }
}

fn counting_state(pool_reads: &Arc<AtomicUsize>) -> Arc<crate::state::AppState> {
    let mut state = crate::wiring::testing::state();
    state.providers.pool = Arc::new(CountingPool {
        reads: pool_reads.clone(),
    });
    Arc::new(state)
}

fn counting_seams(settings: Arc<CountingSettings>) -> Arc<Seams> {
    let mut seams = seams();
    Arc::get_mut(&mut seams)
        .expect("a fresh stub seam is unique")
        .settings = settings;
    seams
}

/// Warm the cache on `/v1/models`, then prove every surface answers from that snapshot and
/// that alias data changes only with the next build.
#[tokio::test]
async fn warm_public_listings_share_cached_accounts_and_aliases() {
    let pool_reads = Arc::new(AtomicUsize::new(0));
    let settings_reads = Arc::new(AtomicUsize::new(0));
    let rows = BTreeMap::from([(
        SETTING_KEY.to_owned(),
        json!([{ "alias": "fast", "target": "gpt-4o", "enabled": true }]),
    )]);
    let settings = Arc::new(CountingSettings {
        rows: Mutex::new(rows),
        reads: settings_reads.clone(),
    });
    let router = app(
        counting_state(&pool_reads),
        counting_seams(settings.clone()),
    );

    let first = send(&router, get("/v1/models", None)).await;
    assert_eq!(first.status, StatusCode::OK);
    assert!(first.json()["data"]
        .as_array()
        .expect("a list")
        .iter()
        .any(|entry| entry["id"] == json!("fast")));

    // A later settings write must wait for the TTL, not leak into a warm request.
    settings
        .rows
        .lock()
        .expect("settings lock")
        .insert(SETTING_KEY.to_owned(), json!([]));

    let second = send(&router, get("/v1/models", None)).await;
    assert_eq!(second.status, StatusCode::OK);
    assert!(second.json()["data"]
        .as_array()
        .expect("a list")
        .iter()
        .any(|entry| entry["id"] == json!("fast")),
        "the alias comes from the cached listing");

    let gemini = send(&router, get("/v1beta/models", None)).await;
    assert_eq!(gemini.status, StatusCode::OK);
    assert!(gemini.json()["models"]
        .as_array()
        .expect("models")
        .iter()
        .any(|entry| entry["displayName"] == json!("gpt-4o")));

    let tags = send(&router, get("/api/tags", None)).await;
    assert_eq!(tags.status, StatusCode::OK);
    let tags_body = tags.json();
    let tag_models = tags_body["models"].as_array().expect("models");
    assert!(tag_models
        .iter()
        .any(|entry| entry["name"] == json!("gpt-4o:latest")));
    assert!(tag_models
        .iter()
        .any(|entry| entry["name"] == json!("fast:latest")));

    let show = send(
        &router,
        post("/api/show", &json!({ "model": "gpt-4o" }), None),
    )
    .await;
    assert_eq!(show.status, StatusCode::OK);
    assert_eq!(show.json()["modelfile"], json!("FROM gpt-4o"));

    assert_eq!(pool_reads.load(Ordering::SeqCst), 1);
    assert_eq!(settings_reads.load(Ordering::SeqCst), 1);
}

/// Aliases are rendered in Gemini's shape and resolved by `/api/show`, both from the
/// warm cached snapshot (no pool or settings reads after the first listing).
#[tokio::test]
async fn aliases_reach_gemini_and_ollama_show_from_the_cached_listing() {
    let pool_reads = Arc::new(AtomicUsize::new(0));
    let settings_reads = Arc::new(AtomicUsize::new(0));
    let settings = Arc::new(CountingSettings {
        rows: Mutex::new(BTreeMap::from([(
            SETTING_KEY.to_owned(),
            json!([
                { "alias": "fast", "target": "gpt-4o", "enabled": true },
                { "alias": "named", "target": "gpt-4o", "description": "Named path", "enabled": true },
                { "alias": "off", "target": "gpt-4o", "enabled": false }
            ]),
        )])),
        reads: settings_reads.clone(),
    });
    let router = app(counting_state(&pool_reads), counting_seams(settings));

    assert_eq!(send(&router, get("/v1/models", None)).await.status, StatusCode::OK);

    let gemini = send(&router, get("/v1beta/models", None)).await;
    assert_eq!(gemini.status, StatusCode::OK);
    let body = gemini.json();
    let models = body["models"].as_array().expect("models");
    let fast = models
        .iter()
        .find(|entry| entry["name"] == json!("models/fast"))
        .expect("enabled alias listed");
    assert_eq!(fast, &json!({
        "name": "models/fast",
        "displayName": "fast (gpt-4o)",
        "inputTokenLimit": 0,
        "outputTokenLimit": 0,
        "supportedGenerationMethods": ["generateContent", "streamGenerateContent"]
    }));
    let named = models
        .iter()
        .find(|entry| entry["name"] == json!("models/named"))
        .expect("described alias listed");
    assert_eq!(named["displayName"], json!("Named path"));
    assert_eq!(named["description"], json!("Named path"));
    assert!(!models.iter().any(|entry| entry["name"] == json!("models/off")));

    let show = send(
        &router,
        post("/api/show", &json!({ "model": "fast:latest" }), None),
    )
    .await;
    assert_eq!(show.status, StatusCode::OK);
    let show = show.json();
    assert_eq!(show["modelfile"], json!("FROM gpt-4o"));
    assert_eq!(show["waypoint_alias"], json!(true));
    assert_eq!(show["waypoint_target"], json!("gpt-4o"));

    let off = send(
        &router,
        post("/api/show", &json!({ "model": "off" }), None),
    )
    .await;
    assert_eq!(off.status, StatusCode::NOT_FOUND);
    assert_eq!(pool_reads.load(Ordering::SeqCst), 1);
    assert_eq!(settings_reads.load(Ordering::SeqCst), 1);
}

/// `MODEL_CATALOG_TTL_MS=0` stays an off switch on the shared route cache too.
#[tokio::test]
async fn a_zero_ttl_rebuilds_the_shared_listing_every_request() {
    let pool_reads = Arc::new(AtomicUsize::new(0));
    let settings_reads = Arc::new(AtomicUsize::new(0));
    let settings = Arc::new(CountingSettings {
        rows: Mutex::new(BTreeMap::new()),
        reads: settings_reads.clone(),
    });
    let mut state = crate::wiring::testing::state();
    state.providers.pool = Arc::new(CountingPool {
        reads: pool_reads.clone(),
    });
    state.providers.catalog_cache =
        Arc::new(crate::wiring::catalog_cache::CatalogCache::new(0));
    let router = app(Arc::new(state), counting_seams(settings));

    for path in ["/v1/models", "/v1beta/models"] {
        let response = send(&router, get(path, None)).await;
        assert_eq!(response.status, StatusCode::OK);
    }
    assert_eq!(pool_reads.load(Ordering::SeqCst), 2);
    assert_eq!(settings_reads.load(Ordering::SeqCst), 2);
}
