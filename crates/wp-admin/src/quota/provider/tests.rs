//! Tests for the meter classification, the audited divisor and the two Copilot plan shapes.

use super::*;
use crate::quota::payload::parse_reading;
use serde_json::json;

/// The meter list is derived: Zen is pay-as-you-go, so it has no card of numbers and
/// says why, while Go does. A hand-maintained list is how the exemption gets
/// forgotten.
#[test]
fn only_the_three_metered_providers_have_a_meter() {
    for provider in ProviderName::ALL {
        assert_eq!(
            has_meter(provider),
            matches!(
                provider,
                ProviderName::GithubCopilot | ProviderName::Codex | ProviderName::OpencodeGo
            ),
            "{provider}"
        );
    }
    assert!(no_quota_reason(ProviderName::OpencodeZen).contains("pay-as-you-go"));
    assert!(no_quota_reason(ProviderName::Anthropic).contains("bills against a balance"));
}

/// **The audited divisor.** 1e8 units per dollar: the field is named
/// `limitMicroCents` and is not one, and reading the name literally reported every
/// amount at one tenth while the percentages stayed right.
#[test]
fn a_meter_amount_is_divided_by_the_audited_unit() {
    assert_eq!(meter_units_per_usd(), 1e8);
    assert_eq!(meter_usd(1_200_000_000.0), 12.0);
    assert_eq!(meter_usd(3_000_000_000.0), 30.0);
    assert_eq!(meter_usd(6_000_000_000.0), 60.0);
    assert_ne!(meter_usd(1_200_000_000.0), 1.2, "the field name is a lie");
}

/// A paid plan's snapshot reports `percent_remaining`, and the used figure is
/// derived from it. Deriving `remaining` independently is how the two numbers drift.
#[test]
fn a_paid_copilot_snapshot_derives_the_used_percentage() {
    let payload = json!({
        "copilot_plan": "individual",
        "access_type_sku": "copilot_pro",
        "quota_reset_date": "2026-04-01T00:00:00Z",
        "quota_snapshots": {
            "premium_interactions": {"total": 300, "remaining": 225, "percent_remaining": 75, "unlimited": false}
        }
    });
    let now = chrono::NaiveDate::from_ymd_opt(2026, 3, 15)
        .expect("a real date")
        .and_hms_opt(0, 0, 0)
        .expect("a real time");
    let reading = parse_reading(ProviderName::GithubCopilot, &payload, now).expect("parsed");
    let window = &reading.windows[0];
    assert_eq!(window.key, "premium_interactions");
    assert_eq!(window.used_percent, 25.0);
    assert_eq!(window.remaining_percent, 75.0);
    assert_eq!(window.total, Some(300.0));
    assert_eq!(window.unit, QuotaUnit::Requests);
    assert_eq!(window.reset_at.as_deref(), Some("2026-04-01T00:00:00.000Z"));
    assert_eq!(reading.plan.as_deref(), Some("Copilot Pro"));
}

/// **The inversion.** On a free plan `limited_user_quotas` holds the REMAINING count,
/// so reading it as "used" shows the card backwards.
#[test]
fn a_free_copilot_plan_treats_the_limited_quota_as_remaining() {
    let payload = json!({
        "access_type_sku": "free",
        "limited_user_reset_date": "2026-04-01T00:00:00Z",
        "monthly_quotas": {"chat": 50, "completions": 2000},
        "limited_user_quotas": {"chat": 10, "completions": 500}
    });
    let reading = parse_reading(
        ProviderName::GithubCopilot,
        &payload,
        chrono::NaiveDate::from_ymd_opt(2026, 3, 15)
            .expect("a real date")
            .and_hms_opt(0, 0, 0)
            .expect("a real time"),
    )
    .expect("parsed");
    let chat = reading.windows.iter().find(|w| w.key == "chat").expect("chat");
    assert_eq!(chat.total, Some(50.0));
    assert_eq!(chat.used, Some(40.0), "50 allowed, 10 remaining, 40 used");
    assert_eq!(chat.used_percent, 80.0);
    assert_eq!(chat.remaining_percent, 20.0);
    assert_eq!(reading.plan.as_deref(), Some("Copilot Free"));

    // A plan with no windows at all is a reason, not an empty card.
    let none = parse_copilot(&serde_json::Map::new(), &json!({}));
    assert!(none.unwrap_err().reason.contains("no quota windows"));
}

/// The plan label falls back to the premium allowance, which is the one number that
/// differs by plan, and the plus tier wins over the substring `PRO`.
#[test]
fn the_plan_label_is_inferred_from_the_strings_then_the_allowance() {
    let plus = record(Some(&json!({"access_type_sku": "copilot_pro_plus"})));
    assert_eq!(copilot_plan(&plus), "Copilot Pro+");
    let business = record(Some(&json!({"copilot_plan": "business"})));
    assert_eq!(copilot_plan(&business), "Copilot Business");
    let by_allowance = record(Some(&json!({"monthly_quotas": {"premium_interactions": 1000}})));
    assert_eq!(copilot_plan(&by_allowance), "Copilot Enterprise");
    let unknown = record(Some(&json!({"access_type_sku": "weird_sku"})));
    assert_eq!(copilot_plan(&unknown), "Copilot WEIRD_SKU");
    let nothing = record(Some(&json!({})));
    assert_eq!(copilot_plan(&nothing), "GitHub Copilot");
}
