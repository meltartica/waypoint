//! Tests for attribution: alert dedupe, abort exclusion and truncation.

use super::*;
use chrono::NaiveDate;
use wp_types::ProviderName;

fn entry(status: RequestStatus, outcome: Option<StreamOutcome>) -> RequestLogEntry {
    let mut entry = RequestLogEntry::new(
        "u1",
        ProviderName::Openai,
        "gpt-4o",
        NaiveDate::from_ymd_opt(2026, 3, 15)
            .expect("a real date")
            .and_hms_opt(12, 0, 0)
            .expect("a real time"),
    );
    entry.status = status;
    entry.outcome = outcome;
    entry
}

/// A client abort is not a failure alert. The caller left; telling them their request
/// failed tells them what they just did.
#[test]
fn an_abort_is_not_a_failure_alert() {
    assert!(!should_notify_failure(&entry(RequestStatus::Success, None)));
    assert!(should_notify_failure(&entry(RequestStatus::Failed, None)));
    assert!(
        !should_notify_failure(&entry(RequestStatus::Failed, Some(StreamOutcome::ClientAbort))),
        "an abort must not alert"
    );
    assert!(!should_notify_failure(&entry(
        RequestStatus::RateLimited,
        Some(StreamOutcome::ClientAbort)
    )));
    assert!(should_notify_failure(&entry(
        RequestStatus::RateLimited,
        Some(StreamOutcome::Streamed)
    )));
}

/// The dedupe key names provider, model and key, so an outage is one alert rather than
/// one per request — and two keys failing the same model are two signals.
#[test]
fn a_failure_is_deduped_per_provider_model_and_key() {
    let mut first = entry(RequestStatus::Failed, None);
    first.attribution.gateway_key_id = Some("k1".to_owned());
    let mut second = first.clone();
    second.attribution.gateway_key_id = Some("k2".to_owned());
    let anonymous = entry(RequestStatus::Failed, None);

    assert_eq!(failure_dedupe_key(&first), "openai:gpt-4o:k1");
    assert_ne!(failure_dedupe_key(&first), failure_dedupe_key(&second));
    assert_eq!(failure_dedupe_key(&anonymous), "openai:gpt-4o:-");
}

/// A suppressed row still reports which account was used, because that is account
/// health rather than usage history. A stored row does not, because the writer touches
/// the account itself.
#[test]
fn a_no_log_row_still_touches_the_account() {
    let mut quiet = entry(RequestStatus::Success, None);
    quiet.account_id = Some("a1".to_owned());
    assert_eq!(account_to_touch(&quiet), None);
    quiet.no_log = true;
    assert_eq!(account_to_touch(&quiet), Some("a1"));
    quiet.account_id = None;
    assert_eq!(account_to_touch(&quiet), None);
}

/// Truncation respects character boundaries: the input is attacker-controlled, and a
/// byte slice mid-character panics the writer.
#[test]
fn a_truncated_user_agent_keeps_whole_characters() {
    let long = "é".repeat(400);
    let cut = truncate(&long, USER_AGENT_MAX_BYTES);
    assert!(cut.len() <= USER_AGENT_MAX_BYTES);
    assert!(cut.chars().all(|c| c == 'é'));
    assert_eq!(truncate("short", USER_AGENT_MAX_BYTES), "short");

    let mut agent = Attribution::none();
    agent.user_agent = Some(long);
    assert_eq!(
        agent.user_agent_for_storage().map(str::len),
        Some(USER_AGENT_MAX_BYTES),
        "500 bytes is still a character boundary for two-byte characters"
    );
}
