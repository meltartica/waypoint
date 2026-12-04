//! `/healthz` must answer with no database at all.
//!
//! This is the bug the split exists for: the TS `/healthz` ran a `SELECT 1`, an `INSERT` and a
//! 90-day read per call, so a database outage failed the liveness probe and Docker restarted a
//! healthy process - a restart loop that made the outage longer.

use axum::body::Body;
use axum::http::{Request, StatusCode};
use tower::ServiceExt;

use crate::wiring::testing;

/// The fixture pool is lazy and never connects, so a handler that touched it would either fail
/// or hang. Answering 200 here proves neither happened.
#[tokio::test]
async fn liveness_answers_without_a_database() {
    let app = super::router().with_state(std::sync::Arc::new(testing::state()));
    let response = app
        .oneshot(Request::builder().uri("/healthz").body(Body::empty()).expect("a request"))
        .await
        .expect("the router answers");
    assert_eq!(response.status(), StatusCode::OK);
    let body = axum::body::to_bytes(response.into_body(), 64 * 1024).await.expect("a body");
    let text = String::from_utf8_lossy(&body);
    assert!(text.contains("maxInFlight"), "{text}");
    // The replica name is how a scaled deployment proves it is balanced, and it is the only
    // identifying fact this unauthenticated endpoint is allowed to carry.
    assert!(text.contains("replica"), "{text}");
}
