//! The read path: `stored row > declared default`, with the environment seeding the
//! default and an invalid stored value falling back.
//!
//! Ported from the snapshot half of `apps/api/src/services/instance-settings.ts`.
//!
//! Readings are **synchronous**. That was a deliberate decision in the TypeScript
//! and it survives the port: `jwt.sign` takes an `expiresIn` synchronously, a
//! concurrency policy check cannot become `async` for a number, and the snapshot is
//! what makes those reads possible. The failure mode of a stale snapshot is a
//! setting taking effect a few seconds late, which is the right trade for a value
//! read on every request.
//!
//! ## Three behaviours worth stating
//!
//! - A stored row **wins** over the default, and an env var never overrides a stored
//!   row: the environment seeds the default only.
//! - A stored value that **no longer validates** (hand-edited, or written by an
//!   older build with wider bounds) falls back to the default. Serving a malformed
//!   setting would let one bad row take down requests, which is worse than quietly
//!   ignoring it — and the settings page still shows the row for an operator to fix.
//! - A row this build does not know is ignored: the registry is the contract.

use std::collections::BTreeMap;

use serde_json::Value;
use wp_db::models::system_setting::SystemSettingRow;

use super::validate::validate;
use super::{definition, definitions, Env, SettingValue};

/// The concurrency cap used when `gateway.maxInflight` says nothing usable.
///
/// **256, not uncapped.** `0` has two plausible readings ("spend nothing" and
/// "unlimited") and so does a malformed row, and a cap that silently does nothing
/// is exactly the bug this constant exists to prevent. The registry's declared
/// default stays `0` because that is the value an operator is invited to leave
/// alone; the reader turns it into a real cap.
pub const DEFAULT_MAX_INFLIGHT: u32 = 256;

/// Where a resolved value came from.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ValueSource {
    /// A stored row that validated.
    Database,
    /// The declared default, because there was no row or the row did not validate.
    Default,
}

/// One setting, resolved, with its provenance.
#[derive(Debug, Clone, PartialEq)]
pub struct ResolvedSetting {
    /// The key.
    pub key: &'static str,
    /// The value. For a duration this is milliseconds.
    pub value: SettingValue,
    /// Where it came from.
    pub source: ValueSource,
}

impl ResolvedSetting {
    /// The value as a number, when it is one.
    pub fn number(&self) -> Option<f64> {
        self.value.as_number()
    }
}

/// The in-memory snapshot of every declared setting.
///
/// Starts as the declared defaults, so a request that arrives before the first load
/// — or while the database is unreachable — still gets a working value instead of
/// `None`.
#[derive(Debug, Clone, PartialEq)]
pub struct Snapshot {
    values: BTreeMap<&'static str, ResolvedSetting>,
}

impl Snapshot {
    /// A snapshot holding only the declared defaults, seeded from `env`.
    pub fn seeded(env: &dyn Env) -> Self {
        let values = definitions()
            .iter()
            .map(|entry| {
                (
                    entry.key,
                    ResolvedSetting {
                        key: entry.key,
                        value: entry.default_value(env),
                        source: ValueSource::Default,
                    },
                )
            })
            .collect();
        Self { values }
    }

    /// Load every stored row, replacing the previous couple of values.
    ///
    /// Best-effort and safe to call repeatedly; a row for a key this build does not
    /// know is ignored rather than added, because the registry is the contract and an
    /// unknown key has no type or bounds to validate against.
    pub fn load(&mut self, rows: &[SystemSettingRow], env: &dyn Env) {
        let stored: BTreeMap<&str, &Value> = rows
            .iter()
            .filter_map(|row| Some((row.key.as_str(), row.value.value()?)))
            .collect();

        for entry in definitions() {
            let resolved = stored
                .get(entry.key)
                .and_then(|raw| validate(entry, raw).ok())
                .map(|value| ResolvedSetting {
                    key: entry.key,
                    value,
                    source: ValueSource::Database,
                })
                .unwrap_or_else(|| ResolvedSetting {
                    key: entry.key,
                    value: entry.default_value(env),
                    source: ValueSource::Default,
                });
            self.values.insert(entry.key, resolved);
        }
    }

    /// One setting, when the key is declared.
    pub fn get(&self, key: &str) -> Option<&ResolvedSetting> {
        definition(key).and_then(|entry| self.values.get(entry.key))
    }

    /// One setting's value, when the key is declared.
    pub fn value(&self, key: &str) -> Option<&SettingValue> {
        self.get(key).map(|resolved| &resolved.value)
    }

    /// A numeric setting. `None` when the key is undeclared or not a number.
    pub fn number(&self, key: &str) -> Option<f64> {
        self.value(key).and_then(SettingValue::as_number)
    }

    /// A duration setting, in **milliseconds**.
    pub fn millis(&self, key: &str) -> Option<f64> {
        definition(key).filter(|entry| entry.is_duration())?;
        self.number(key)
    }

    /// The effective concurrent-generation cap.
    ///
    /// `gateway.maxInflight` of `0`, a negative, a non-numeric row or a missing key
    /// all resolve to [`DEFAULT_MAX_INFLIGHT`]. Only a value at or above 1 is a cap
    /// the operator chose, and the registry's own maximum keeps it under 10,001.
    pub fn max_inflight(&self) -> u32 {
        match self.number("gateway.maxInflight") {
            Some(value) if value.is_finite() && value >= 1.0 => {
                // Validated to be under 10_001, and saturating for a hand-edited row.
                value.min(f64::from(u32::MAX)) as u32
            }
            _ => DEFAULT_MAX_INFLIGHT,
        }
    }

    /// Every setting, in registry order, for the API and the UI.
    pub fn list(&self) -> Vec<&ResolvedSetting> {
        definitions()
            .iter()
            .filter_map(|entry| self.values.get(entry.key))
            .collect()
    }

    /// How many declared settings currently hold a value that came from the database.
    ///
    /// This is the number a boot report should print, and the distinction matters:
    /// counting the rows *read* would include a stored key this build no longer
    /// declares, which `load` deliberately ignores — so an instance whose only stored
    /// row is retired would report "1 setting loaded" while every live setting is
    /// still the environment default. A count that can say that is worse than no count.
    pub fn stored_count(&self) -> usize {
        self.list()
            .iter()
            .filter(|setting| setting.source == ValueSource::Database)
            .count()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::settings::StaticEnv;
    use chrono::NaiveDate;
    use serde_json::json;
    use wp_db::JsonColumn;

    fn epoch() -> chrono::NaiveDateTime {
        NaiveDate::from_ymd_opt(1970, 1, 1)
            .expect("a real date")
            .and_hms_opt(0, 0, 0)
            .expect("a real time")
    }

    fn row(key: &str, value: Value) -> SystemSettingRow {
        SystemSettingRow {
            key: key.to_owned(),
            value: JsonColumn::value_of(value),
            updated_at: epoch(),
        }
    }

    fn empty() -> StaticEnv {
        StaticEnv::empty()
    }

    /// The precedence rule: a stored row wins over the declared default, and an env
    /// var — which only seeds the default — cannot override it.
    #[test]
    fn a_stored_row_wins_over_the_default_and_over_the_environment() {
        let env = StaticEnv::empty().with("GATEWAY_MAX_BODY_MB", "40");
        let mut snapshot = Snapshot::seeded(&env);
        assert_eq!(snapshot.number("gateway.maxBodyMb"), Some(40.0), "the env seeds the default");

        snapshot.load(&[row("gateway.maxBodyMb", json!(64))], &env);
        let resolved = snapshot.get("gateway.maxBodyMb").expect("declared");
        assert_eq!(resolved.value, SettingValue::Number(64.0));
        assert_eq!(resolved.source, ValueSource::Database, "the row wins over the env seed");
    }

    /// A stored value that no longer validates falls back to the default instead of
    /// taking the server down, and the fallback is visible as `Default`.
    #[test]
    fn the_stored_count_counts_settings_not_rows() {
        let env = empty();
        let mut snapshot = Snapshot::seeded(&env);
        assert_eq!(snapshot.stored_count(), 0, "nothing is stored before a load");

        snapshot.load(&[row("gateway.maxBodyMb", json!(64))], &env);
        assert_eq!(snapshot.stored_count(), 1);

        // A stored key this build no longer declares is ignored by `load`, so it must
        // not be counted: an instance whose only row is retired would otherwise report a
        // value in force that nothing reads.
        snapshot.load(
            &[
                row("gateway.maxBodyMb", json!(64)),
                row("retired.setting", json!(1)),
            ],
            &env,
        );
        assert_eq!(snapshot.stored_count(), 1);

        // A stored row that fails validation is not in force either: the default is.
        snapshot.load(&[row("gateway.maxBodyMb", json!("not-a-number"))], &env);
        assert_eq!(snapshot.stored_count(), 0);
    }

    #[test]
    fn an_invalid_stored_value_falls_back_to_the_default() {
        let env = empty();
        let mut snapshot = Snapshot::seeded(&env);
        snapshot.load(
            &[
                row("auth.accessTokenTtl", json!("999d")),
                row("gateway.maxBodyMb", json!("not-a-number")),
                row("audit.maxPending", json!(50_000)),
                row("unknown.setting", json!(1)),
            ],
            &env,
        );
        let access = snapshot.get("auth.accessTokenTtl").expect("declared");
        assert_eq!(access.value, SettingValue::Number(86_400_000.0));
        assert_eq!(access.source, ValueSource::Default);
        assert_eq!(snapshot.number("gateway.maxBodyMb"), Some(25.0));
        assert_eq!(snapshot.number("audit.maxPending"), Some(50_000.0));
        assert!(snapshot.get("unknown.setting").is_none(), "an undeclared key is ignored");
        assert_eq!(snapshot.list().len(), crate::settings::REGISTRY_LEN);
    }

    /// A duration row is stored in milliseconds and read back in milliseconds, and
    /// the duration accessor refuses a key that is not one.
    #[test]
    fn a_duration_reads_as_milliseconds() {
        let env = empty();
        let mut snapshot = Snapshot::seeded(&env);
        snapshot.load(&[row("webhooks.expiryWindowMs", json!("12h"))], &env);
        assert_eq!(snapshot.get("webhooks.expiryWindowMs").expect("declared").value,
            SettingValue::Number(43_200_000.0));
        assert_eq!(snapshot.millis("accounts.quarantineMs"), Some(120_000.0));
        assert_eq!(snapshot.millis("gateway.maxInflight"), None, "not a duration");
    }

    /// **The invariant.** `gateway.maxInflight` of `0`, a negative or garbage means
    /// **256**, never "uncapped". Two plausible readings of `0` ("spend nothing" and
    /// "unlimited") is how a cap silently does nothing, so the reader picks a real
    /// number and the UI says so.
    #[test]
    fn a_zero_or_malformed_max_inflight_means_256_not_uncapped() {
        let env = empty();
        let mut snapshot = Snapshot::seeded(&env);
        assert_eq!(snapshot.max_inflight(), 256, "the declared default 0 is not uncapped");

        snapshot.load(&[row("gateway.maxInflight", json!(0))], &env);
        assert_eq!(snapshot.max_inflight(), 256);

        snapshot.load(&[row("gateway.maxInflight", json!(-40))], &env);
        assert_eq!(snapshot.max_inflight(), 256, "a negative row falls back, then reads as 256");

        snapshot.load(&[row("gateway.maxInflight", json!("lots"))], &env);
        assert_eq!(snapshot.max_inflight(), 256);

        snapshot.load(&[row("gateway.maxInflight", json!(40))], &env);
        assert_eq!(snapshot.max_inflight(), 40, "a chosen cap is honoured");

        snapshot.load(&[row("gateway.maxInflight", json!(1))], &env);
        assert_eq!(snapshot.max_inflight(), 1, "1 is a cap, not 'unset'");
    }

    /// A JSON-null row is not a setting: it reads as the default rather than as a
    /// value the snapshot then has to special-case at every call site.
    #[test]
    fn a_json_null_row_is_the_default() {
        let env = empty();
        let mut snapshot = Snapshot::seeded(&env);
        snapshot.load(
            &[SystemSettingRow {
                key: "gateway.maxBodyMb".to_owned(),
                value: JsonColumn::json_null(),
                updated_at: epoch(),
            }],
            &env,
        );
        let resolved = snapshot.get("gateway.maxBodyMb").expect("declared");
        assert_eq!(resolved.value, SettingValue::Number(25.0));
        assert_eq!(resolved.source, ValueSource::Default);
    }
}
