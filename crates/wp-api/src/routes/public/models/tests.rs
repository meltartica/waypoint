//! Invariant 6: the public listing leaks no credential.
//!
//! `/v1/models` is unauthenticated by design, so the only thing standing between a database
//! column and the internet is that this handler reads exactly two fields. The test plants
//! every secret on the account and asserts none of them reaches the body.

use super::*;
use axum::body::Body;
use axum::http::StatusCode;
use futures::future::BoxFuture;
use serde_json::Value;
use tower::ServiceExt as _;
use wp_types::{Account, ProviderName};

use crate::routes::public::seams::request_seams;
use crate::wiring::routing::AccountPool;

/// **Invariant 6.** Unauthenticated, and every credential field stays out of the body.
///
/// The wrong answer is not a crash: it is a 200 that quietly includes an `api_key`, which no
/// other test would notice.
#[tokio::test]
async fn the_public_model_listing_leaks_no_credential() {
    let mut state = crate::wiring::testing::state();
    state.providers.pool = Arc::new(PlantingPool);
    let state = Arc::new(state);
    let app = crate::routes::router(state);
    let response = app
        .oneshot(
            axum::extract::Request::builder()
                .uri("/v1/models")
                .body(Body::empty())
                .expect("request"),
        )
        .await
        .expect("response");
    assert_eq!(response.status(), StatusCode::OK, "no credential is required");
    let body = axum::body::to_bytes(response.into_body(), 256 * 1024)
        .await
        .expect("body");
    let text = String::from_utf8_lossy(&body).into_owned();
    for marker in [
        "SK-SECRET-MARKER",
        "OAUTH-ACCESS-MARKER",
        "OAUTH-REFRESH-MARKER",
        "SESSION-COOKIE-MARKER",
        "SESSION-TOKEN-MARKER",
        "API-KEY-HASH-MARKER",
    ] {
        assert!(!text.contains(marker), "{marker} reached the public listing");
    }
    assert!(text.contains("gpt-4o"), "the model ids are the point of the listing");
    assert_eq!(
        serde_json::from_str::<Value>(&text).expect("json")["object"],
        json!("list")
    );
}

/// The measured regression: two requests inside the TTL cost **one** pool read.
///
/// `GET /v1/models` is unauthenticated and rebuilt the listing per caller. At 100 concurrent
/// callers that was 46% Postgres CPU against 36% for the TypeScript gateway, whose listing
/// comes out of a ten-second cache; `CatalogCache` is the port of it.
#[tokio::test]
async fn a_second_request_inside_the_ttl_reuses_the_listing() {
    use std::sync::atomic::{AtomicUsize, Ordering};

    use crate::routes::public::harness::{get, send};

    struct CountingPool(Arc<AtomicUsize>);

    impl AccountPool for CountingPool {
        fn accounts<'a>(
            &'a self,
            tenant: Option<&'a str>,
        ) -> BoxFuture<'a, Vec<wp_adapters::RoutingAccount>> {
            self.0.fetch_add(1, Ordering::SeqCst);
            PlantingPool.accounts(tenant)
        }
    }

    let mut state = crate::wiring::testing::state();
    let reads = Arc::new(AtomicUsize::new(0));
    state.providers.pool = Arc::new(CountingPool(reads.clone()));
    let app = crate::routes::router(Arc::new(state));

    for _ in 0..2 {
        let response = send(&app, get("/v1/models", None)).await;
        assert_eq!(response.status, StatusCode::OK);
    }
    assert_eq!(reads.load(Ordering::SeqCst), 1, "one pool read, two requests");
}

/// A pool holding one account with every credential field populated.
struct PlantingPool;

impl AccountPool for PlantingPool {
    fn accounts<'a>(&'a self, _tenant: Option<&'a str>) -> BoxFuture<'a, Vec<wp_adapters::RoutingAccount>> {
        Box::pin(async {
            vec![wp_adapters::RoutingAccount::new(
                Account {
                    id: "account-1".to_owned(),
                    created_by_user_id: None,
                    provider: ProviderName::Openai,
                    active: true,
                    priority: None,
                    last_used_at: None,
                    created_at: "2026-01-01T00:00:00Z".to_owned(),
                    api_key: Some("SK-SECRET-MARKER".to_owned()),
                    api_key_hash: Some("API-KEY-HASH-MARKER".to_owned()),
                    oauth_code: None,
                    access_token: Some("OAUTH-ACCESS-MARKER".to_owned()),
                    refresh_token: Some("OAUTH-REFRESH-MARKER".to_owned()),
                    token_expires_at: None,
                    session_cookie: Some("SESSION-COOKIE-MARKER".to_owned()),
                    session_token: Some("SESSION-TOKEN-MARKER".to_owned()),
                    session_expires_at: None,
                    org_id: None,
                    nickname: None,
                    endpoint: None,
                    custom_headers: None,
                },
                vec!["gpt-4o".to_owned()],
            )]
        })
    }
}

/// **The stored alias reaches the wire, and only as an alias.** `SETTING_KEY` is a constant
/// both sides spell, and a listing that read a different one would answer an empty alias set
/// with no error anywhere. The disabled alias must not be advertised, and neither alias may
/// appear as a routable provider model.
#[tokio::test]
async fn the_route_lists_enabled_aliases_and_only_as_waypoint_models() {
    use crate::routes::public::harness::{app, get, seams_with_settings, send};

    let mut state = crate::wiring::testing::state();
    state.providers.pool = Arc::new(PlantingPool);
    let state = Arc::new(state);
    let seams = seams_with_settings(vec![(
        SETTING_KEY,
        json!([
            { "alias": "fast", "target": "gpt-4o", "enabled": true },
            { "alias": "off", "target": "gpt-4o", "enabled": false }
        ]),
    )]);
    let response = send(&app(state, seams), get("/v1/models", None)).await;
    assert_eq!(response.status, StatusCode::OK);
    let body = response.json();
    let data = body["data"].as_array().expect("a list");
    let fast = data
        .iter()
        .find(|entry| entry["id"] == json!("fast"))
        .expect("an enabled alias is discoverable");
    assert_eq!(fast["owned_by"], json!("waypoint"));
    assert_eq!(fast["waypoint_alias"], json!(true));
    assert!(
        !data.iter().any(|entry| entry["id"] == json!("off")),
        "a disabled alias resolves to nothing, so it is not advertised"
    );
    assert!(
        data.iter()
            .filter(|entry| entry["waypoint_alias"].is_null())
            .all(|entry| entry["owned_by"] != json!("waypoint")),
        "no alias and no unnamed claim is a provider model: {body}"
    );
}

/// An alias is discoverable here, marked as this gateway's own name rather than a provider's,
/// and carries its target so a client can tell what it will reach.
#[tokio::test]
async fn an_enabled_alias_is_listed_as_a_waypoint_model() {
    let mut state = crate::wiring::testing::state();
    state.providers.pool = Arc::new(PlantingPool);
    let state = Arc::new(state);
    let seams = crate::routes::public::harness::seams();
    let listing = catalog(&state, &seams).await;
    // The stored blob is an **array** of rows: `parse_aliases` is the one definition of its
    // shape (`wp_admin::catalog::aliases`, whose own tests pin it), and a map keyed by alias
    // name parses to nothing at all.
    let aliases = parse_aliases(&json!([
        { "alias": "fast", "target": "gpt-4o", "enabled": true }
    ]));
    assert_eq!(aliases.len(), 1);
    let object = alias_json(&aliases[0], &listing.catalog);
    assert_eq!(object["id"], json!("fast"));
    assert_eq!(object["owned_by"], json!("waypoint"));
    assert_eq!(object["waypoint_target"], json!("gpt-4o"));
}

/// **The fallback seam, both directions.** A request that carries seams uses exactly those;
/// a request that carries none gets the pool-backed set. Proving only the second half would
/// pass against a `request_seams` that ignored the extension and broke every test fixture.
///
/// Inside a runtime: `Seams::production` clones a live `PgPool`, and sqlx spawns the pool's
/// maintainer task, which panics outside a Tokio context.
#[tokio::test]
async fn the_request_seams_fall_back_to_the_pool_backed_set() {
    let state = crate::wiring::testing::state();
    let bare = axum::extract::Request::builder()
        .uri("/v1/models")
        .body(Body::empty())
        .expect("request");
    let fallback = request_seams(&state, &bare);

    let attached = crate::routes::public::seams::Seams::empty();
    let (mut parts, _) = axum::extract::Request::builder()
        .uri("/v1/models")
        .body(Body::empty())
        .expect("request")
        .into_parts();
    parts.extensions.insert(attached.clone());
    let carried = request_seams(&state, &axum::extract::Request::from_parts(parts, Body::empty()));

    assert!(
        Arc::ptr_eq(&carried, &attached),
        "the seams a layer attached are the ones the handler reads"
    );
    assert!(
        !Arc::ptr_eq(&fallback, &attached),
        "a request with no seams gets the pool-backed set instead"
    );
}
