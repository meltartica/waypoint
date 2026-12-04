//! The normalized quota shape, and the JSON reading every provider payload shares.
//!
//! Ported from the parsing half of `apps/api/src/services/quota.ts`. Every number a
//! provider reports is normalized into [`QuotaWindow`]: `0 …= 100` used percent, a derived
//! remaining percent, an ISO reset instant when one exists, and — where the window is
//! denominated in something richer than a percentage — the used and total amounts with
//! their unit.
//!
//! The provider-specific payload shapes live in [`super::payload`]; this module is the
//! vocabulary they all speak.
//!
//! ## A reset instant arrives in three shapes
//!
//! An ISO string, an epoch number in seconds **or** milliseconds, and a count of seconds
//! from now. A reader that assumed one shape silently reported a reset in 1970, which
//! looks like a data problem rather than a parsing one.
//!
//! ## Two details that decide whether the card is right
//!
//! - **`remaining_percent` is derived**, never taken from a second field: two sources of
//!   one number drift the moment a payload omits one of them.
//! - **A percentage is clamped**, so "120% used" renders as 0% remaining rather than
//!   -20%.

use chrono::{DateTime, Duration, NaiveDateTime, Utc};
use serde_json::{Map, Value};

/// What a window's `used`/`total` pair is denominated in.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum QuotaUnit {
    /// USD, from a subscription meter.
    Usd,
    /// A count of requests or interactions.
    Requests,
    /// A bare percentage, when the provider reports only that.
    Percent,
}

impl QuotaUnit {
    /// The spelling the wire uses.
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Usd => "USD",
            Self::Requests => "requests",
            Self::Percent => "percent",
        }
    }
}

/// One normalized window of a provider's allowance.
#[derive(Debug, Clone, PartialEq)]
pub struct QuotaWindow {
    /// Stable key, e.g. `session` or `month`.
    pub key: String,
    /// The provider's own label for it.
    pub label: String,
    /// `0 …= 100`, as the provider reports it.
    pub used_percent: f64,
    /// Derived from `used_percent`. See the module doc.
    pub remaining_percent: f64,
    /// When it resets, ISO, when the payload said.
    pub reset_at: Option<String>,
    /// Amount used, when the window is denominated in more than a percentage.
    pub used: Option<f64>,
    /// Amount allowed.
    pub total: Option<f64>,
    /// What the amounts are.
    pub unit: QuotaUnit,
}

impl QuotaWindow {
    /// Attach amounts and their unit.
    pub fn with_amounts(mut self, used: Option<f64>, total: Option<f64>, unit: QuotaUnit) -> Self {
        self.used = used;
        self.total = total;
        self.unit = unit;
        self
    }
}

/// One provider's reading, normalized.
#[derive(Debug, Clone, PartialEq)]
pub struct QuotaReading {
    /// The windows, in the provider's own order.
    pub windows: Vec<QuotaWindow>,
    /// A plan label, when the payload lets one be inferred.
    pub plan: Option<String>,
    /// The upstream payload, for the "what did the provider actually say" drawer.
    ///
    /// Never contains a subscriber or payment-method id: the OpenCode parser strips them,
    /// because echoing them back to a browser is how an internal id leaks.
    pub raw: Value,
}

/// Why a quota surface could not be read.
///
/// A `String` reason, not a status: the whole point of this module is that a provider with
/// no public usage API, an expired token or a changed response shape surfaces as
/// `status: "unavailable"` with a sentence, never as a 500 and never as an empty page.
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
#[error("{reason}")]
pub struct QuotaError {
    /// A sentence for the operator.
    pub reason: String,
}

impl QuotaError {
    /// A reason.
    pub fn new(reason: impl Into<String>) -> Self {
        Self {
            reason: reason.into(),
        }
    }
}

/// Clamp a percentage into range without inventing a negative.
pub fn clamp_percent(value: f64) -> f64 {
    if !value.is_finite() {
        return 0.0;
    }
    value.clamp(0.0, 100.0)
}

/// Build one window, deriving `remaining_percent` from the clamped used figure.
pub fn build_window(
    key: &str,
    label: &str,
    used_percent: f64,
    reset_at: Option<String>,
) -> QuotaWindow {
    let clamped = clamp_percent(used_percent);
    QuotaWindow {
        key: key.to_owned(),
        label: label.to_owned(),
        used_percent: clamped,
        remaining_percent: clamp_percent(100.0 - clamped),
        reset_at,
        used: None,
        total: None,
        unit: QuotaUnit::Percent,
    }
}

/// A JSON number or a numeric string as `f64`.
pub fn to_number(value: Option<&Value>) -> Option<f64> {
    match value? {
        Value::Number(number) => number.as_f64().filter(|value| value.is_finite()),
        Value::String(text) => text.trim().parse::<f64>().ok(),
        _ => None,
    }
}

/// The first present key, so camelCase and snake_case payloads both work.
pub fn field<'a>(source: &'a Map<String, Value>, names: &[&str]) -> Option<&'a Value> {
    names
        .iter()
        .find_map(|name| source.get(*name).filter(|value| !value.is_null()))
}

/// An object, or an empty map when the value is anything else.
///
/// The TypeScript's `toRecord` did exactly this, and it is why a changed response shape
/// produces "no windows" rather than a crash.
pub fn record(value: Option<&Value>) -> Map<String, Value> {
    value
        .and_then(Value::as_object)
        .cloned()
        .unwrap_or_default()
}

/// An epoch instant as ISO.
///
/// Providers use **seconds** and **milliseconds** in the same field family, so the
/// magnitude decides: anything at or above `1e12` is already milliseconds.
pub fn iso_from_epoch(value: Option<&Value>) -> Option<String> {
    let raw = to_number(value)?;
    if raw <= 0.0 {
        return None;
    }
    let millis = if raw < 1e12 { raw * 1000.0 } else { raw };
    let seconds = (millis / 1000.0) as i64;
    let nanos = ((millis % 1000.0) * 1_000_000.0) as u32;
    let instant = DateTime::<Utc>::from_timestamp(seconds, nanos)?;
    Some(instant.to_rfc3339_opts(chrono::SecondsFormat::Millis, true))
}

/// An ISO date string, normalized.
pub fn iso_from_date_string(value: Option<&Value>) -> Option<String> {
    let text = value?.as_str()?.trim();
    if text.is_empty() {
        return None;
    }
    let parsed = DateTime::parse_from_rfc3339(text).ok()?;
    Some(
        parsed
            .with_timezone(&Utc)
            .to_rfc3339_opts(chrono::SecondsFormat::Millis, true),
    )
}

/// `resetsAt` / `resets_at` as ISO, an epoch, or a count of seconds from `now`.
///
/// ISO first: the OpenCode console reports an ISO date, and a plain parse round-trips it
/// exactly rather than through a float.
pub fn parse_reset_at(source: &Map<String, Value>, now: NaiveDateTime) -> Option<String> {
    if let Some(iso) = iso_from_date_string(field(source, &["resetsAt", "resets_at"])) {
        return Some(iso);
    }
    if let Some(iso) = iso_from_epoch(field(source, &["reset_at", "resetAt"])) {
        return Some(iso);
    }
    let after = to_number(field(source, &["reset_after_seconds", "resetAfterSeconds"]))
        .filter(|seconds| *seconds > 0.0)?;
    let target = now + Duration::milliseconds((after * 1000.0) as i64);
    Some(
        DateTime::<Utc>::from_naive_utc_and_offset(target, Utc)
            .to_rfc3339_opts(chrono::SecondsFormat::Millis, true),
    )
}

#[cfg(test)]
mod tests;
