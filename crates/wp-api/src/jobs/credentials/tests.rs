//! The expiry alert's decisions: who hears it, how often, and what the payload says.

use wp_features::hooks::WebhookDelivery;

use super::{counted, event_of, DEDUPE_WINDOW_MS, WINDOW_SECONDS};
use crate::routes::admin::accounts::row_with_secret;

fn account(expires_in_seconds: i64) -> wp_db::models::account::AccountRow {
    let mut row = row_with_secret("sk-live");
    row.provider = "anthropic".to_owned();
    row.email = Some("ops@example.com".to_owned());
    row.nickname = Some("Ops".to_owned());
    row.token_expires_at = Some((1_800_000_000 + expires_in_seconds) as i32);
    row
}

#[test]
fn an_expiry_alert_names_the_account_and_how_long_is_left() {
    let event = event_of(&account(WINDOW_SECONDS), 1_800_000_000);
    assert_eq!(event.user_id, None, "an instance-level event goes to every webhook");
    assert_eq!(event.dedupe_key, format!("account:{}", account(0).id));
    assert_eq!(event.payload["provider"], "anthropic");
    assert_eq!(event.payload["email"], "ops@example.com");
    assert_eq!(event.payload["hoursLeft"], 24.0);
    assert_eq!(event.payload["expiresAt"], 1_800_086_400_i64);
}

#[test]
fn the_hours_left_are_rounded_to_one_decimal() {
    // A payload with fifteen significant digits reads as a machine talking to itself, and
    // the value is a warning threshold, not an accounting figure.
    let event = event_of(&account(3_600), 1_800_000_000);
    assert_eq!(event.payload["hoursLeft"], 1.0);
    let event = event_of(&account(5_400), 1_800_000_000);
    assert_eq!(event.payload["hoursLeft"], 1.5);
}

#[test]
fn the_window_and_the_suppression_are_the_same_length() {
    // The bug this pins: a 60-second window swept every six hours suppresses nothing, so
    // one account alerts four times a day. Whichever number changes, these two stay paired.
    assert_eq!(DEDUPE_WINDOW_MS as i64, WINDOW_SECONDS * 1_000);
}

#[test]
fn a_delivery_that_succeeded_resets_the_failure_count() {
    let ok = WebhookDelivery {
        ok: true,
        status: Some(200),
        error: None,
    };
    assert_eq!(counted(7, &ok), 0);

    let failed = WebhookDelivery {
        ok: false,
        status: Some(500),
        error: Some("the receiver answered 500".to_owned()),
    };
    assert_eq!(counted(7, &failed), 8);

    // Silence counts as a failure: a receiver that never answered is not a success, which
    // is why `lastStatus: null` is its own state in the UI.
    let silent = WebhookDelivery {
        ok: false,
        status: None,
        error: Some("connection refused".to_owned()),
    };
    assert!(silent.never_answered());
    assert_eq!(counted(0, &silent), 1);
}
