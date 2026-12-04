//! Which providers have a meter at all, and the one payload whose two plan shapes
//! disagree about what `remaining` means.
//!
//! Ported from the provider half of `apps/api/src/services/quota.ts`. Waypoint already
//! knows what it *served* (the `requests` table) but not what a subscription has
//! **left**, which lives upstream behind each provider's own usage surface.
//!
//! ## Not every provider has a meter, and the page must say why
//!
//! Two distinct reasons end in the same place:
//!
//! - **per-token API providers** (OpenAI, Anthropic, Google, Groq, DeepSeek, Mistral,
//!   Xiaomi) bill against a balance and publish no "how much is left";
//! - **`opencode_zen` is pay-as-you-go credit, not a metered subscription.** Only
//!   `opencode_go` has a console meter, so Zen belongs here rather than rendering a
//!   permanent "unavailable" card — the usage aggregate answers it instead.
//!
//! The list is derived from [`METERED`], not hand-maintained, so a provider with no
//! meter is exempt by default instead of being forgotten.
//!
//! ## The OpenCode meter divisor is 1e8, not 1e9
//!
//! The upstream field is named `limitMicroCents`, and it is **not** micro-cents: a live
//! 5-hour meter reports `1200000000` for a plan whose allowance is **$12**, so
//! `1e8` units = US$1. Reading the name literally divided every amount by ten, while the
//! percentages stayed right because they are ratios of two amounts and the error
//! cancels — which is exactly why it went unnoticed.

use futures::future::BoxFuture;
use serde_json::{Map, Value};
use wp_types::ProviderName;

use super::types::{
    build_window, field, iso_from_date_string, record, to_number, QuotaError, QuotaReading,
    QuotaUnit, QuotaWindow,
};

/// The credential material a usage surface needs.
///
/// Borrowed from the account row rather than an [`wp_types::Account`], because the
/// reader needs three optional fields and nothing else — and an account projection
/// would tempt a caller into passing the whole credential set to an external endpoint.
#[derive(Debug, Clone, Copy, Default)]
pub struct MeterAccount<'a> {
    /// The OAuth access token, for a provider that meters with one.
    pub access_token: Option<&'a str>,
    /// The browser cookie, for a console-only meter.
    pub session_cookie: Option<&'a str>,
    /// The workspace/console id, which one meter cannot work without.
    pub org_id: Option<&'a str>,
}

/// Reads one provider's usage payload.
///
/// The transport is the implementation's problem: this module only decides what a
/// payload means. That is what makes every test here run with no socket, and it keeps
/// the exact header set (which is provider policy, and changes without notice) out of
/// the policy code.
pub trait QuotaReader {
    /// Fetch the payload for one account. A provider that rejects the credential is an
    /// error with a sentence, never a panic.
    fn read(
        &self,
        provider: ProviderName,
        account: &MeterAccount<'_>,
    ) -> BoxFuture<'_, Result<Value, QuotaError>>;
}

/// The providers with a published remaining-allowance API.
///
/// `opencode_go` and not `opencode_zen`: Zen is pay-as-you-go credit with nothing to
/// read, and treating it as metered would show a permanent "unavailable" card.
pub const METERED: [ProviderName; 3] = [
    ProviderName::GithubCopilot,
    ProviderName::Codex,
    ProviderName::OpencodeGo,
];

/// Whether this provider publishes a meter.
pub fn has_meter(provider: ProviderName) -> bool {
    METERED.contains(&provider)
}

/// Why a provider has no meter, phrased for the Quota page.
pub fn no_quota_reason(provider: ProviderName) -> &'static str {
    if provider == ProviderName::OpencodeZen {
        return "OpenCode Zen is pay-as-you-go credit, not a metered subscription, so there is nothing to read. See usage below.";
    }
    "This provider bills against a balance and publishes no remaining-usage API. See usage below."
}

/// How many meter units make one US dollar.
///
/// 1e8, not the 1e9 the field name suggests. The audit: every live limit lands exactly
/// on a round dollar figure at 1e8 (12, 30, 60) and on a nonsensical decimal at 1e9
/// (1.2, 3, 6). If this ever needs re-deriving, prefer that roundness check over the
/// field's name.
pub const fn meter_units_per_usd() -> f64 {
    1e8
}

/// Convert a console meter amount to USD.
pub fn meter_usd(units: f64) -> f64 {
    units / meter_units_per_usd()
}

/// The Copilot windows, in the order the card shows them.
pub const COPILOT_WINDOWS: [(&str, &str); 3] = [
    ("premium_interactions", "Premium requests"),
    ("chat", "Chat"),
    ("completions", "Completions"),
];

/// Parse a GitHub Copilot `copilot_internal/user` payload.
///
/// Two plan shapes live in this one document:
///
/// - **paid** plans answer with `quota_snapshots`, carrying `total` / `remaining` /
///   `percent_remaining`, and whichever three the payload omits are derived;
/// - **free/limited** plans answer with `monthly_quotas` (the allowance) plus
///   `limited_user_quotas`, which holds the **remaining** count. Reading that as "used"
///   inverts the card to "0% used / 100% used", so the inversion happens here, once.
pub fn parse_copilot(
    data: &Map<String, Value>,
    raw: &Value,
) -> Result<QuotaReading, QuotaError> {
    let snapshots = record(field(data, &["quota_snapshots", "quotaSnapshots"]));
    let mut windows: Vec<QuotaWindow> = Vec::new();

    if !snapshots.is_empty() {
        let reset = iso_from_date_string(field(data, &["quota_reset_date", "quotaResetDate"]));
        for (key, label) in COPILOT_WINDOWS {
            let snapshot = record(field(&snapshots, &[key]));
            if snapshot.is_empty() {
                continue;
            }
            let unlimited = field(&snapshot, &["unlimited"]).and_then(Value::as_bool) == Some(true);
            let total = to_number(field(&snapshot, &["total", "entitlement"])).unwrap_or(0.0);
            let remaining = to_number(field(&snapshot, &["remaining"]));
            let used = to_number(field(&snapshot, &["used"]));
            let percent_remaining =
                to_number(field(&snapshot, &["percent_remaining", "percentRemaining"]));

            let used_percent = if let Some(percent) = percent_remaining {
                100.0 - percent
            } else if total > 0.0 && remaining.is_some() {
                (total - remaining.unwrap_or(total)) / total * 100.0
            } else if total > 0.0 && used.is_some() {
                used.unwrap_or(0.0) / total * 100.0
            } else if unlimited {
                0.0
            } else {
                continue;
            };
            windows.push(
                build_window(key, label, used_percent, reset.clone()).with_amounts(
                    used,
                    (total > 0.0).then_some(total),
                    QuotaUnit::Requests,
                ),
            );
        }
    } else {
        let monthly = record(field(data, &["monthly_quotas", "monthlyQuotas"]));
        let remaining_quotas =
            record(field(data, &["limited_user_quotas", "limitedUserQuotas"]));
        let reset = iso_from_date_string(field(
            data,
            &["limited_user_reset_date", "limitedUserResetDate"],
        ));
        for (key, label) in COPILOT_WINDOWS {
            let total = to_number(field(&monthly, &[key])).unwrap_or(0.0);
            if total <= 0.0 {
                continue;
            }
            // `limited_user_quotas` counts DOWN to zero, so it is the remaining count.
            let remaining = to_number(field(&remaining_quotas, &[key]))
                .unwrap_or(0.0)
                .clamp(0.0, total);
            windows.push(
                build_window(key, label, (total - remaining) / total * 100.0, reset.clone())
                    .with_amounts(
                        Some(total - remaining),
                        Some(total),
                        QuotaUnit::Requests,
                    ),
            );
        }
    }

    if windows.is_empty() {
        return Err(QuotaError::new(
            "Copilot returned no quota windows for this plan.",
        ));
    }
    Ok(QuotaReading {
        windows,
        plan: Some(copilot_plan(data)),
        raw: raw.clone(),
    })
}

/// The plan label, inferred from the strings the payload sends and then from the
/// premium allowance, which is the one number that differs by plan.
///
/// The payload reports a plan/SKU but never a display name, so a card with no label
/// would be unreadable. The order matters: `PRO` is a substring of `PRO+`, so the
/// plus tier is checked first.
pub fn copilot_plan(data: &Map<String, Value>) -> String {
    let plan = field(data, &["copilot_plan", "copilotPlan"])
        .and_then(Value::as_str)
        .unwrap_or_default();
    let sku = field(data, &["access_type_sku", "accessTypeSku"])
        .and_then(Value::as_str)
        .unwrap_or_default();
    let combined = format!("{sku} {plan}").to_uppercase();

    if combined.contains("PRO+") || combined.contains("PRO_PLUS") || combined.contains("PROPLUS") {
        return "Copilot Pro+".to_owned();
    }
    for (needle, label) in [
        ("ENTERPRISE", "Copilot Enterprise"),
        ("BUSINESS", "Copilot Business"),
        ("STUDENT", "Copilot Student"),
        ("FREE", "Copilot Free"),
        ("PRO", "Copilot Pro"),
    ] {
        if combined.contains(needle) {
            return label.to_owned();
        }
    }

    let monthly = record(field(data, &["monthly_quotas", "monthlyQuotas"]));
    let premium = to_number(field(&monthly, &["premium_interactions"])).unwrap_or(0.0);
    if premium >= 1_400.0 {
        "Copilot Pro+".to_owned()
    } else if premium >= 900.0 {
        "Copilot Enterprise".to_owned()
    } else if premium >= 250.0 {
        "Copilot Business".to_owned()
    } else if premium > 0.0 {
        "Copilot Free".to_owned()
    } else if combined.trim().is_empty() {
        "GitHub Copilot".to_owned()
    } else {
        format!("Copilot {}", combined.trim())
    }
}

#[cfg(test)]
mod tests;
