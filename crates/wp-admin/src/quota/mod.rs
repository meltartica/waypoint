//! Per-account provider quota, and what Waypoint itself served.
//!
//! Ported from `getQuotas` / `getProviderUsage` in `apps/api/src/services/quota.ts`.
//!
//! ## Two different questions, deliberately in one module
//!
//! - **Quota** is what the *provider* says is left, read from its own usage surface and
//!   normalized into [`QuotaWindow`]s.
//! - **Usage** is what the *gateway* recorded in `requests`. It is the only truthful
//!   thing to show for a per-token provider, and it is what makes a metered subscription
//!   legible next to its meter.
//!
//! Keeping them apart matters because a page that showed "cost so far" in a place a
//! reader expects "remaining allowance" would be wrong in the direction of false
//! comfort.
//!
//! ## Nothing here ever throws
//!
//! A provider with no public usage API, an expired token or a changed response shape
//! must surface as `status: "unavailable"` with a reason — never as a 500 and never as
//! an empty page. One provider outage cannot blank the card list, so each account
//! resolves independently.

pub mod payload;
pub mod provider;
pub mod types;

use chrono::NaiveDateTime;
use serde_json::Value;
use wp_types::ProviderName;

pub use provider::{
    has_meter, meter_units_per_usd, meter_usd, no_quota_reason, MeterAccount, QuotaReader,
    METERED,
};
pub use types::{
    build_window, clamp_percent, QuotaError, QuotaReading, QuotaUnit, QuotaWindow,
};

/// Whether a card has numbers.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum QuotaStatus {
    /// The provider answered and the payload produced windows.
    Ok,
    /// There is nothing to read, and [`AccountQuota::reason`] says why.
    Unavailable,
}

/// One account's quota card.
#[derive(Debug, Clone, PartialEq)]
pub struct AccountQuota {
    /// The account row id.
    pub account_id: String,
    /// Which provider.
    pub provider: ProviderName,
    /// Display name, when the account has one.
    pub nickname: Option<String>,
    /// Whether there are numbers.
    pub status: QuotaStatus,
    /// Why there are no numbers, when there are none.
    pub reason: Option<String>,
    /// A plan label, when the payload let one be inferred.
    pub plan: Option<String>,
    /// The windows, empty for an unavailable card.
    pub windows: Vec<QuotaWindow>,
    /// The upstream payload for the "what did the provider actually say" drawer.
    pub raw: Option<Value>,
    /// When the card was read.
    pub fetched_at: NaiveDateTime,
}

/// The account projection the quota page needs.
///
/// Five borrowed fields, not a credential row: the meter needs at most three of them and
/// the card needs the rest, and a wider struct would tempt a caller into passing a
/// secret it never uses.
pub struct QuotaAccount<'a> {
    /// The account row id.
    pub id: &'a str,
    /// Which provider.
    pub provider: ProviderName,
    /// Display name.
    pub nickname: Option<&'a str>,
    /// The credential material a meter needs.
    pub meter: MeterAccount<'a>,
}

/// Quota for every account on the instance.
///
/// All accounts resolve independently, so one unreachable provider cannot blank the page.
/// The order is the caller's (the query orders by provider then priority), which is what
/// the page renders.
pub async fn account_quotas(
    accounts: &[QuotaAccount<'_>],
    reader: &dyn QuotaReader,
    now: NaiveDateTime,
) -> Vec<AccountQuota> {
    let mut cards = Vec::with_capacity(accounts.len());
    for account in accounts {
        let base = AccountQuota {
            account_id: account.id.to_owned(),
            provider: account.provider,
            nickname: account.nickname.map(str::to_owned),
            status: QuotaStatus::Unavailable,
            reason: None,
            plan: None,
            windows: Vec::new(),
            raw: None,
            fetched_at: now,
        };

        // A provider with no meter is not asked. Reading it would produce a permanent
        // "unavailable" card and an outbound request that could only fail.
        if !has_meter(account.provider) {
            cards.push(AccountQuota {
                reason: Some(no_quota_reason(account.provider).to_owned()),
                ..base
            });
            continue;
        }

        let payload = match reader.read(account.provider, &account.meter).await {
            Ok(payload) => payload,
            Err(err) => {
                cards.push(AccountQuota {
                    reason: Some(err.reason),
                    ..base
                });
                continue;
            }
        };
        match payload::parse_reading(account.provider, &payload, now) {
            Ok(reading) => cards.push(AccountQuota {
                status: QuotaStatus::Ok,
                plan: reading.plan,
                windows: reading.windows,
                raw: Some(reading.raw),
                ..base
            }),
            Err(err) => cards.push(AccountQuota {
                reason: Some(err.reason),
                ..base
            }),
        }
    }
    cards
}

/// What the gateway served for one provider, as the aggregate reads it.
#[derive(Debug, Clone, PartialEq)]
pub struct ProviderTotals {
    /// Which provider.
    pub provider: ProviderName,
    /// Requests recorded.
    pub requests: u64,
    /// Prompt tokens.
    pub input_tokens: u64,
    /// Completion tokens.
    pub output_tokens: u64,
    /// Cache-read tokens, reported separately: they are not extra tokens.
    pub cache_read_tokens: u64,
    /// Cache-write tokens.
    pub cache_write_tokens: u64,
    /// Sum of recorded cost in USD. An unpriced request contributes 0.
    pub cost: f64,
    /// How many of `requests` could not be priced.
    ///
    /// Without this, a provider whose models are missing from the catalog shows `$0.00`
    /// that reads as "free" rather than "unknown".
    pub unpriced_requests: u64,
}

/// The table the Quota page shows under the cards.
#[derive(Debug, Clone, PartialEq)]
pub struct ProviderUsage {
    /// Which provider.
    pub provider: ProviderName,
    /// Requests recorded.
    pub requests: u64,
    /// Prompt tokens.
    pub input_tokens: u64,
    /// Completion tokens.
    pub output_tokens: u64,
    /// Cache-read tokens.
    pub cache_read_tokens: u64,
    /// Cache-write tokens.
    pub cache_write_tokens: u64,
    /// Recorded cost.
    pub cost: f64,
    /// Unpriced requests.
    pub unpriced_requests: u64,
}

impl From<&ProviderTotals> for ProviderUsage {
    fn from(totals: &ProviderTotals) -> Self {
        Self {
            provider: totals.provider,
            requests: totals.requests,
            input_tokens: totals.input_tokens,
            output_tokens: totals.output_tokens,
            cache_read_tokens: totals.cache_read_tokens,
            cache_write_tokens: totals.cache_write_tokens,
            cost: totals.cost,
            unpriced_requests: totals.unpriced_requests,
        }
    }
}

/// Merge the recorded totals with the providers that merely **have an account**.
///
/// A configured provider with no traffic is included with zeros, because building this
/// table from `requests` alone silently omitted it — which reads as "missing", not
/// "unused". Sorted most-expensive first, then by volume, then alphabetically, so an
/// untouched provider falls to the bottom deterministically instead of by insertion
/// order.
pub fn provider_usage(
    totals: &[ProviderTotals],
    known_providers: &[ProviderName],
) -> Vec<ProviderUsage> {
    let mut rows: Vec<ProviderUsage> = Vec::new();
    for provider in known_providers {
        if !rows.iter().any(|row| row.provider == *provider) {
            rows.push(ProviderUsage {
                provider: *provider,
                requests: 0,
                input_tokens: 0,
                output_tokens: 0,
                cache_read_tokens: 0,
                cache_write_tokens: 0,
                cost: 0.0,
                unpriced_requests: 0,
            });
        }
    }
    for totals in totals {
        match rows.iter_mut().find(|row| row.provider == totals.provider) {
            Some(row) => *row = ProviderUsage::from(totals),
            None => rows.push(ProviderUsage::from(totals)),
        }
    }
    rows.sort_by(|a, b| {
        b.cost
            .partial_cmp(&a.cost)
            .unwrap_or(std::cmp::Ordering::Equal)
            .then(b.requests.cmp(&a.requests))
            .then(a.provider.as_str().cmp(b.provider.as_str()))
    });
    rows
}

#[cfg(test)]
mod tests;
