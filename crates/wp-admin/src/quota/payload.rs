//! How each provider shapes its usage payload.
//!
//! Split from [`super::types`] because it is a different concern: `types` is the
//! vocabulary (what a window is, how a reset instant is written), and this is the three
//! documents that vocabulary has to survive.
//!
//! ## Codex
//!
//! Windows arrive as `used_percent` (0-100) for a primary (5h) and a secondary (7d) rate
//! limit, with additional product limits ("Spark") alongside under `additional_rate_limits`.
//!
//! ## OpenCode Go
//!
//! The field is named `limitMicroCents` and it is **not** micro-cents — see
//! [`super::provider::meter_usd`] for the audit. The monthly meter carries no `resetsAt`
//! upstream, so the subscription period end stands in for it, which is what the console
//! itself displays for that window. Subscriber and payment-method ids are dropped rather
//! than echoed back to a browser.
//!
//! ## GitHub Copilot
//!
//! The two-plan payload is parsed in [`super::provider::parse_copilot`]: which plan an
//! account is on is a provider question, not a shape question.

use chrono::NaiveDateTime;
use serde_json::{Map, Value};
use wp_types::ProviderName;

use super::provider::parse_copilot;
use super::types::{
    build_window, field, iso_from_date_string, parse_reset_at, record, to_number, QuotaError,
    QuotaReading, QuotaUnit, QuotaWindow,
};

/// The Codex meter names, in the order the card shows them.
pub const CODEX_WINDOWS: [(&str, &str); 2] =
    [("session", "Session · 5h"), ("weekly", "Weekly · 7d")];

/// The OpenCode subscription's own meter names.
pub const OPENCODE_METERS: [(&str, &str); 3] = [
    ("fiveHour", "5-hour rolling"),
    ("week", "Weekly"),
    ("month", "Monthly"),
];

/// Parse a Codex usage payload.
pub fn parse_codex(
    data: &Map<String, Value>,
    raw: &Value,
    now: NaiveDateTime,
) -> Result<QuotaReading, QuotaError> {
    let mut windows = Vec::new();
    read_rate_limit(
        &mut windows,
        &record(field(data, &["rate_limit", "rateLimit"])),
        "",
        "",
        now,
    );

    if let Some(additional) =
        field(data, &["additional_rate_limits", "additionalRateLimits"]).and_then(Value::as_array)
    {
        for entry in additional {
            let entry = record(Some(entry));
            let name = field(
                &entry,
                &["limit_name", "limitName", "metered_feature", "meteredFeature"],
            )
            .and_then(Value::as_str)
            .filter(|name| !name.is_empty())
            .unwrap_or("Additional")
            .to_owned();
            read_rate_limit(
                &mut windows,
                &record(field(&entry, &["rate_limit", "rateLimit"])),
                &format!("_{name}"),
                &format!(" · {name}"),
                now,
            );
        }
    }

    if windows.is_empty() {
        return Err(QuotaError::new(
            "Codex returned no rate-limit windows for this plan.",
        ));
    }

    let plan = match field(data, &["plan_type", "planType"]).and_then(Value::as_str) {
        Some(plan) => format!("ChatGPT {plan}"),
        None => "ChatGPT Codex".to_owned(),
    };
    Ok(QuotaReading {
        windows,
        plan: Some(plan),
        raw: raw.clone(),
    })
}

/// Read one rate-limit object into up to two windows.
///
/// The suffix marks an additional product limit, so two "Session · 5h" windows cannot
/// collide in the card's keyed list.
fn read_rate_limit(
    windows: &mut Vec<QuotaWindow>,
    rate_limit: &Map<String, Value>,
    suffix: &str,
    suffix_label: &str,
    now: NaiveDateTime,
) {
    for (position, (key, label)) in CODEX_WINDOWS.into_iter().enumerate() {
        let (snake, camel) = if position == 0 {
            ("primary_window", "primaryWindow")
        } else {
            ("secondary_window", "secondaryWindow")
        };
        let window = record(field(rate_limit, &[snake, camel]));
        if window.is_empty() {
            continue;
        }
        let used = to_number(field(&window, &["used_percent", "usedPercent"])).unwrap_or(0.0);
        windows.push(build_window(
            &format!("{key}{suffix}"),
            &format!("{label}{suffix_label}"),
            used,
            parse_reset_at(&window, now),
        ));
    }
}

/// Parse an OpenCode Go console payload.
pub fn parse_opencode(
    data: &Map<String, Value>,
    now: NaiveDateTime,
) -> Result<QuotaReading, QuotaError> {
    let access = record(field(data, &["access", "subscription"]));
    let mut meters = record(field(&access, &["meters"]));
    if meters.is_empty() {
        return Err(QuotaError::new(
            "The OpenCode response carried no subscription meters, so this account may have no active plan.",
        ));
    }

    let ends_at = iso_from_date_string(field(&access, &["endsAt", "ends_at"]));
    let month = record(field(&meters, &["month"]));
    if iso_from_date_string(field(&month, &["resetsAt", "resets_at"])).is_none() {
        if let (Some(end), Some(month)) = (ends_at.clone(), meters.get_mut("month")) {
            if let Some(object) = month.as_object_mut() {
                object.insert("resetsAt".to_owned(), Value::String(end));
            }
        }
    }

    let mut windows = Vec::new();
    for (key, label) in OPENCODE_METERS {
        let meter = record(field(&meters, &[key]));
        if meter.is_empty() {
            continue;
        }
        let limit_units =
            to_number(field(&meter, &["limitMicroCents", "limit_micro_cents"])).unwrap_or(0.0);
        let used_units =
            to_number(field(&meter, &["usedMicroCents", "used_micro_cents"])).unwrap_or(0.0);
        if limit_units <= 0.0 {
            continue;
        }
        let limit = super::provider::meter_usd(limit_units);
        let used = super::provider::meter_usd(used_units);
        windows.push(
            build_window(key, label, (used / limit) * 100.0, parse_reset_at(&meter, now))
                .with_amounts(Some(round_cents(used)), Some(round_cents(limit)), QuotaUnit::Usd),
        );
    }
    if windows.is_empty() {
        return Err(QuotaError::new(
            "The OpenCode subscription reported no meters with a non-zero limit.",
        ));
    }

    let cancelling = field(&access, &["cancelAtPeriodEnd"]).and_then(Value::as_bool) == Some(true);
    let plan = match &ends_at {
        Some(end) => format!(
            "{} {}",
            if cancelling { "Cancels" } else { "Renews" },
            end.get(..10).unwrap_or(end.as_str())
        ),
        None => "OpenCode Go".to_owned(),
    };

    let raw = serde_json::json!({
        "access": {
            "startsAt": field(&access, &["startsAt"]).cloned().unwrap_or(Value::Null),
            "endsAt": field(&access, &["endsAt"]).cloned().unwrap_or(Value::Null),
            "cancelAtPeriodEnd": cancelling,
            "meters": Value::Object(meters),
        }
    });
    Ok(QuotaReading {
        windows,
        plan: Some(plan),
        raw,
    })
}

/// Two decimals, because the card shows money.
fn round_cents(amount: f64) -> f64 {
    (amount * 100.0).round() / 100.0
}

/// Parse a payload into windows, dispatching on the provider.
pub fn parse_reading(
    provider: ProviderName,
    payload: &Value,
    now: NaiveDateTime,
) -> Result<QuotaReading, QuotaError> {
    let data = record(Some(payload));
    match provider {
        ProviderName::GithubCopilot => parse_copilot(&data, payload),
        ProviderName::Codex => parse_codex(&data, payload, now),
        ProviderName::OpencodeGo => parse_opencode(&data, now),
        other => Err(QuotaError::new(format!(
            "No quota source is known for this provider ({}).",
            other.as_str()
        ))),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn at() -> NaiveDateTime {
        chrono::NaiveDate::from_ymd_opt(2026, 3, 15)
            .expect("a real date")
            .and_hms_opt(12, 0, 0)
            .expect("a real time")
    }

    /// Codex: two windows from the main rate limit, plus an additional product limit, each
    /// with its own reset. No windows at all is a reason, not an empty card.
    #[test]
    fn codex_windows_carry_their_reset_and_plan() {
        let payload = json!({
            "plan_type": "plus",
            "rate_limit": {
                "primary_window": {"used_percent": 25.0, "reset_at": 1_774_915_200},
                "secondary_window": {"used_percent": 80, "reset_after_seconds": 3600}
            },
            "additional_rate_limits": [
                {"limit_name": "Spark", "rate_limit": {"primary_window": {"used_percent": 5}}}
            ]
        });
        let reading = parse_reading(ProviderName::Codex, &payload, at()).expect("parsed");
        assert_eq!(reading.plan.as_deref(), Some("ChatGPT plus"));
        let keys: Vec<&str> = reading.windows.iter().map(|w| w.key.as_str()).collect();
        assert_eq!(keys, vec!["session", "weekly", "session_Spark"]);
        assert_eq!(reading.windows[0].used_percent, 25.0);
        assert_eq!(reading.windows[0].remaining_percent, 75.0);
        assert_eq!(
            reading.windows[0].reset_at.as_deref(),
            Some("2026-03-31T00:00:00.000Z")
        );
        assert_eq!(reading.windows[2].label, "Session · 5h · Spark");

        let empty = parse_reading(ProviderName::Codex, &json!({}), at());
        assert!(empty
            .expect_err("no windows")
            .reason
            .contains("no rate-limit windows"));
    }

    /// OpenCode: meters are converted with the audited divisor, the month falls back to the
    /// period end for its reset, and the payload keeps no subscriber id.
    #[test]
    fn opencode_meters_use_the_documented_divisor_and_drop_ids() {
        let payload = json!({
            "access": {
                "startsAt": "2026-03-01T00:00:00Z",
                "endsAt": "2026-03-31T00:00:00Z",
                "cancelAtPeriodEnd": true,
                "subscriberId": "sub_secret",
                "meters": {
                    "fiveHour": {"limitMicroCents": 1_200_000_000_i64, "usedMicroCents": 300_000_000_i64},
                    "week": {"limitMicroCents": 3_000_000_000_i64, "usedMicroCents": 0},
                    "month": {"limitMicroCents": 6_000_000_000_i64, "usedMicroCents": 6_000_000_000_i64}
                }
            }
        });
        let reading = parse_reading(ProviderName::OpencodeGo, &payload, at()).expect("parsed");
        assert_eq!(reading.windows.len(), 3);
        let five = &reading.windows[0];
        assert_eq!(five.total, Some(12.0), "$12 at 1e8 units");
        assert_eq!(five.used, Some(3.0));
        assert_eq!(five.used_percent, 25.0);
        assert_eq!(five.unit, QuotaUnit::Usd);
        let month = &reading.windows[2];
        assert_eq!(month.used_percent, 100.0);
        assert_eq!(
            month.reset_at.as_deref(),
            Some("2026-03-31T00:00:00.000Z"),
            "the monthly meter has no reset of its own"
        );
        assert_eq!(reading.plan.as_deref(), Some("Cancels 2026-03-31"));
        assert!(!reading.raw.to_string().contains("sub_secret"));
    }

    /// An unknown provider and a malformed payload are both "unavailable" with a reason:
    /// nothing in this module ever throws.
    #[test]
    fn an_unknown_provider_is_an_error_with_a_reason() {
        let err = parse_reading(ProviderName::Openai, &json!({}), at()).expect_err("no meter");
        assert!(err.reason.contains("No quota source is known"));
        let opencode = parse_reading(ProviderName::OpencodeGo, &json!({"access": {}}), at());
        assert!(opencode
            .expect_err("no meters")
            .reason
            .contains("no subscription meters"));
    }
}
