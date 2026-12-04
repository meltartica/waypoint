//! Bounds **reject**, they do not clamp.
//!
//! Ported from `validateSetting` / `updateSettings` in
//! `apps/api/src/services/instance-settings.ts`.
//!
//! ## Why rejection, and not a clamp
//!
//! Silently turning a mistyped `100000` minutes into the maximum leaves the
//! operator believing they set what they typed, and the only evidence against that
//! belief is behaviour that appears hours later. A 400 that names the bound is the
//! honest answer, and it is why [`validate()`] returns a result instead of a value.
//!
//! ## Why the write is all-or-nothing
//!
//! One bad value rejects the whole patch ([`update`]). A half-applied settings form
//! is harder to reason about than a rejected one: the operator cannot tell which
//! half landed, and the next save silently re-sends both.
//!
//! ## The unit, once more
//!
//! [`duration_to_ms`] is the **only** place a written duration becomes a number. It
//! accepts the text a person writes (`30s`, `15m`, `24h`, `7d`, `500ms`) and a bare
//! JSON number, which it reads as **milliseconds** — the validated unit — because a
//! bare number from a form and `"60s"` must never mean different things depending
//! on the caller.

use serde_json::{Map, Value};

use super::{DurationUnit, SettingDefinition, SettingKind, SettingValue};
use crate::{Error, SettingFault};

/// A duration as **milliseconds**, from JSON.
///
/// `None` for anything that is not a duration, which the caller turns into a
/// rejection. It does not fall back to a default: a value that cannot be read is
/// not the same thing as a value that was not sent.
pub fn duration_to_ms(raw: &Value) -> Option<f64> {
    match raw {
        Value::Number(number) => number.as_f64().filter(|value| value.is_finite()),
        Value::String(text) => parse_duration_text(text),
        _ => None,
    }
}

/// Parse `1.5h` / `24h` / `500ms` / `60` into milliseconds.
fn parse_duration_text(text: &str) -> Option<f64> {
    let trimmed = text.trim();
    let split = trimmed
        .find(|c: char| !(c.is_ascii_digit() || c == '.'))
        .unwrap_or(trimmed.len());
    let (amount, unit) = trimmed.split_at(split);
    if amount.is_empty() || amount.matches('.').count() > 1 {
        return None;
    }
    let amount: f64 = amount.parse().ok()?;
    if !amount.is_finite() {
        return None;
    }
    let factor = match unit {
        "" | "ms" => DurationUnit::Ms,
        "s" => DurationUnit::Seconds,
        "m" => DurationUnit::Minutes,
        "h" => DurationUnit::Hours,
        "d" => DurationUnit::Days,
        _ => return None,
    };
    Some(amount * factor.millis())
}

/// A millisecond count in the largest unit that divides it exactly.
///
/// `86_400_000` renders as `1d`, not `86400000ms`: a rejected duration otherwise
/// comes back as "must be at most 2592000000", a number the reader has to divide by
/// 86.4 million before it means anything.
pub fn format_duration(ms: f64) -> String {
    if !ms.is_finite() {
        return "0ms".to_owned();
    }
    const UNITS: [(DurationUnit, f64); 5] = [
        (DurationUnit::Days, 86_400_000.0),
        (DurationUnit::Hours, 3_600_000.0),
        (DurationUnit::Minutes, 60_000.0),
        (DurationUnit::Seconds, 1_000.0),
        (DurationUnit::Ms, 1.0),
    ];
    for (unit, factor) in UNITS {
        if ms >= factor && (ms % factor).abs() < f64::EPSILON {
            return format!("{}{}", render_number(ms / factor), unit.as_str());
        }
    }
    format!("{ms}ms")
}

/// A number without a trailing `.0`, so a bound reads as `512` and not `512.0`.
fn render_number(value: f64) -> String {
    if value.fract().abs() < f64::EPSILON && value.abs() < 9.0e15 {
        format!("{}", value as i64)
    } else {
        format!("{value}")
    }
}

/// A bound rendered in the unit a person writes it in.
fn render_bound(definition: &SettingDefinition, value: f64) -> String {
    if definition.is_duration() {
        format_duration(value)
    } else {
        render_number(value)
    }
}

/// Whether a candidate is an acceptable value for a setting.
///
/// The value comes back **as validated**: for a duration that is milliseconds, not
/// the text that was typed. Bounds are enforced, never clamped.
pub fn validate(definition: &SettingDefinition, raw: &Value) -> Result<SettingValue, Error> {
    match definition.kind {
        SettingKind::Boolean => match raw {
            Value::Bool(flag) => Ok(SettingValue::Bool(*flag)),
            _ => Err(reject(definition, "expected true or false")),
        },
        SettingKind::Text => match raw {
            Value::String(text) => Ok(SettingValue::Text(text.clone())),
            _ => Err(reject(definition, "expected text")),
        },
        SettingKind::Number => {
            let numeric = match raw {
                Value::Number(number) => number.as_f64(),
                // A form may post `"25"`, and `Number("25")` accepted it in the TS.
                Value::String(text) => text.trim().parse::<f64>().ok(),
                _ => None,
            }
            .filter(|value| value.is_finite())
            .ok_or_else(|| reject(definition, "expected a number"))?;
            check_bounds(definition, numeric)?;
            Ok(SettingValue::Number(numeric))
        }
        SettingKind::Duration => {
            let millis = duration_to_ms(raw).ok_or_else(|| {
                reject(
                    definition,
                    "expected a duration like 30s, 15m, 24h or 7d",
                )
            })?;
            check_bounds(definition, millis)?;
            Ok(SettingValue::Number(millis))
        }
    }
}

/// The bounds check, shared by `Number` and `Duration`.
fn check_bounds(definition: &SettingDefinition, value: f64) -> Result<(), Error> {
    if let Some(min) = definition.min {
        if value < min {
            return Err(reject(
                definition,
                &format!("must be at least {}", render_bound(definition, min)),
            ));
        }
    }
    if let Some(max) = definition.max {
        if value > max {
            return Err(reject(
                definition,
                &format!("must be at most {}", render_bound(definition, max)),
            ));
        }
    }
    Ok(())
}

/// A rejection that names the key and the rule, never the submitted value.
fn reject(definition: &SettingDefinition, rule: &str) -> Error {
    Error::Validation {
        field: definition.key,
        rule: rule.to_owned(),
    }
}

/// Where a validated value goes.
///
/// A trait rather than a `PgPool` because this crate must be testable offline, and
/// because "which statement performs the upsert" is `wp-db`'s decision, not the
/// registry's.
pub trait SettingStore {
    /// Write one setting. Called only after **every** value in the patch passed.
    fn upsert(&mut self, key: &str, value: SettingValue);
}

/// Write settings, all-or-nothing.
///
/// One unknown key or one out-of-range value rejects the whole patch and
/// [`SettingStore::upsert`] is never called, so a store that was healthy before a
/// rejected save is byte-identical afterwards.
pub fn update(patch: &Map<String, Value>, store: &mut dyn SettingStore) -> Result<(), Error> {
    let mut faults: Vec<SettingFault> = Vec::new();
    let mut writes: Vec<(&'static str, SettingValue)> = Vec::new();

    for (key, raw) in patch {
        let Some(definition) = super::definition(key) else {
            faults.push(SettingFault::new(key.clone(), "Unknown setting."));
            continue;
        };
        match validate(definition, raw) {
            Ok(value) => writes.push((definition.key, value)),
            Err(err) => faults.push(SettingFault::new(key.clone(), err.to_string())),
        }
    }
    if !faults.is_empty() {
        return Err(Error::SettingsRejected(faults));
    }
    for (key, value) in writes {
        store.upsert(key, value);
    }
    Ok(())
}

#[cfg(test)]
mod tests;
