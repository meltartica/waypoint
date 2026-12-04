//! The SSO handoff, driven end to end: start, callback, and the login exchange.
//!
//! The assertions live in their own file so the code above stays inside the
//! three-hundred-line budget a module here is held to.
use super::*;
use crate::routes::public::harness::{app, get, post, seams, send};
use axum::http::StatusCode;

/// SSO is off unless both values are set, and "off" is the no-button state: a 404 from
/// `start`, not a 500 and not a rendered button.
#[tokio::test]
async fn sso_is_off_until_it_is_configured() {
    let state = Arc::new(crate::wiring::testing::state());
    let app = app(state, seams());
    let probe = send(&app, get("/auth/oidc/config", None)).await;
    assert_eq!(probe.status, StatusCode::OK);
    assert_eq!(probe.json()["data"]["enabled"], json!(false));
    // The three fields the login page reads, and only those: `buttonLabel` is an operator's
    // wording (dropping it silently used the page's default), and `clientId` is not part of
    // this contract — the port published it, which is a field the client never asked for.
    assert_eq!(probe.json()["data"]["issuer"], Value::Null);
    assert_eq!(probe.json()["data"]["buttonLabel"], Value::Null);
    assert!(probe.json()["data"].get("clientId").is_none());
    let started = send(&app, post("/auth/oidc/start", &json!({}), None)).await;
    assert_eq!(started.status, StatusCode::NOT_FOUND, "no button, not a broken server");
}

/// The callback's parameters are read from the query string and decoded, because the
/// provider percent-encodes them and an undecoded code fails verification.
#[test]
fn the_callback_parses_and_decodes_code_and_state() {
    assert_eq!(value_of("code=abc&state=xyz", "code").as_deref(), Some("abc"));
    assert_eq!(value_of("code=abc&state=xyz", "state").as_deref(), Some("xyz"));
    assert_eq!(value_of("code=a%2Fb+c", "code").as_deref(), Some("a/b c"));
    assert_eq!(value_of("error=access_denied", "code"), None);
    // A truncated escape is kept, not dropped: the exchange will fail on its own terms.
    assert_eq!(value_of("code=a%2", "code").as_deref(), Some("a%2"));
}

/// A refusal has to survive the trip through a query string: it is one sentence with
/// spaces, quotes and a full stop, and a browser truncates at `#` and `&`.
#[test]
fn a_reason_is_encoded_so_the_page_can_read_it_back() {
    let encoded = encode("The domain \"a&b#c\" is not allowed.");
    assert!(!encoded.contains('&'));
    assert!(!encoded.contains('#'));
    assert!(!encoded.contains(' '));
    assert!(!encoded.contains('"'));
    assert_eq!(decode(&encoded), "The domain \"a&b#c\" is not allowed.");
    assert_eq!(encode("a-b._~"), "a-b._~");
}
