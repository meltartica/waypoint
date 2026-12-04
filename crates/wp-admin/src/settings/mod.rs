//! The instance-settings registry: the declaration machinery, the read path and
//! the write path.
//!
//! Ported from `apps/api/src/services/instance-settings.ts`. Declared **once** in
//! [`registry`], stored in `system_settings`, read synchronously from a
//! [`Snapshot`] refreshed at boot, on write and on a timer. The API and the UI are
//! generated from that one list; there is no second list to keep in sync.
//!
//! ## Precedence, exactly
//!
//! ```text
//! stored row  >  declared default
//! declared default  <-  an environment variable, where the setting has one
//! stored value that no longer validates  ->  the declared default
//! ```
//!
//! An env var **seeds the default**, it does not override a stored row: an
//! install configured by environment keeps working, and the database becomes the
//! place to change it afterwards.
//!
//! ## The unit that broke the first version
//!
//! Bounds are expressed in the unit the value is **validated** in, and for a
//! [`SettingKind::Duration`] that unit is **milliseconds**, never the display unit
//! ([`DurationUnit`]). The first TypeScript registry declared the session lifetimes
//! in hours and days while validation compared milliseconds, so the `24h` default
//! (86,400,000) was rejected for exceeding a maximum of `720` and **both** session
//! settings became unsettable. That is why
//! `every_declared_default_passes_its_own_validation` exists: it is the state every
//! fresh install is in, and it fails the moment a bound and its default disagree
//! about the unit.
//!
//! ## Bounds reject, they never clamp
//!
//! A silently capped value leaves the operator believing they set something else,
//! which is worse than a 400. See [`validate()`].
//!
//! ## Deliberately not in the registry
//!
//! Protocol facts (the MCP version, the models.dev URL, OAuth endpoints),
//! algorithmic constants whose change alters the meaning of stored data, and
//! **secrets**. `legal.documents`, `legal.footer`, the instance spend cap, the
//! routing blob and `model.aliases` live in `system_settings` but are documents and
//! structures read by their owning module, not scalars with bounds.

pub mod registry;
pub mod snapshot;
pub mod validate;

use std::collections::BTreeMap;

use serde_json::Value;

pub use registry::{definition, definitions, REGISTRY_LEN, SETTINGS};
pub use snapshot::{ResolvedSetting, Snapshot, ValueSource};
pub use validate::{format_duration, duration_to_ms, update, validate, SettingStore};

/// What a setting's declared type is.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SettingKind {
    /// A duration. Stored and validated in **milliseconds**.
    Duration,
    /// A plain number.
    Number,
    /// `true` / `false`.
    Boolean,
    /// Free text.
    Text,
}

impl SettingKind {
    /// The spelling the API and the UI render.
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Duration => "duration",
            Self::Number => "number",
            Self::Boolean => "boolean",
            Self::Text => "string",
        }
    }
}

/// The unit a duration is **displayed** in. Storage and bounds are milliseconds.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DurationUnit {
    /// Milliseconds.
    Ms,
    /// Seconds.
    Seconds,
    /// Minutes.
    Minutes,
    /// Hours.
    Hours,
    /// Days.
    Days,
}

impl DurationUnit {
    /// How many milliseconds one of this unit is.
    pub const fn millis(self) -> f64 {
        match self {
            Self::Ms => 1.0,
            Self::Seconds => 1_000.0,
            Self::Minutes => 60_000.0,
            Self::Hours => 3_600_000.0,
            Self::Days => 86_400_000.0,
        }
    }

    /// The spelling a person types.
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Ms => "ms",
            Self::Seconds => "s",
            Self::Minutes => "m",
            Self::Hours => "h",
            Self::Days => "d",
        }
    }
}

/// The environment, injected.
///
/// Four settings seed their default from a variable (`ACCOUNT_QUARANTINE_MS`,
/// `GATEWAY_MAX_INFLIGHT`, `GATEWAY_MAX_BODY_MB`, `PRICES_SYNC_INTERVAL_HOURS`).
/// Reading `std::env` directly would make the default untestable and, worse, would
/// make a test's result depend on the machine it runs on.
pub trait Env {
    /// The variable's value, or `None` when it is unset.
    fn var(&self, name: &str) -> Option<String>;
}

/// The process environment.
#[derive(Debug, Clone, Copy, Default)]
pub struct SystemEnv;

impl Env for SystemEnv {
    fn var(&self, name: &str) -> Option<String> {
        std::env::var(name).ok()
    }
}

/// An environment built from a map.
///
/// For tests, and for seeding defaults from a config file rather than the process
/// environment. Empty by default, so a test that wants the compiled defaults says
/// so instead of inheriting whatever the developer has exported.
#[derive(Debug, Clone, Default)]
pub struct StaticEnv(pub BTreeMap<String, String>);

impl StaticEnv {
    /// An empty environment.
    pub fn empty() -> Self {
        Self(BTreeMap::new())
    }

    /// An environment holding one variable.
    pub fn with(mut self, name: &str, value: &str) -> Self {
        self.0.insert(name.to_owned(), value.to_owned());
        self
    }
}

impl Env for StaticEnv {
    fn var(&self, name: &str) -> Option<String> {
        self.0.get(name).cloned()
    }
}

/// A setting's value as stored, and as the snapshot hands it out.
#[derive(Debug, Clone, PartialEq)]
pub enum SettingValue {
    /// Text.
    Text(String),
    /// A number. For a duration this is **milliseconds**.
    Number(f64),
    /// A flag.
    Bool(bool),
}

impl SettingValue {
    /// The number, when this is one.
    pub fn as_number(&self) -> Option<f64> {
        match self {
            Self::Number(n) => Some(*n),
            _ => None,
        }
    }

    /// The text, when this is text.
    pub fn as_str(&self) -> Option<&str> {
        match self {
            Self::Text(s) => Some(s.as_str()),
            _ => None,
        }
    }

    /// The flag, when this is one.
    pub fn as_bool(&self) -> Option<bool> {
        match self {
            Self::Bool(b) => Some(*b),
            _ => None,
        }
    }

    /// The JSON form stored in `system_settings.value`.
    pub fn to_json(&self) -> Value {
        match self {
            Self::Text(s) => Value::String(s.clone()),
            Self::Number(n) => serde_json::Number::from_f64(*n).map_or(Value::Null, Value::Number),
            Self::Bool(b) => Value::Bool(*b),
        }
    }
}

/// A declared default: a value, or an environment variable that seeds one.
///
/// The environment form carries a **compiled fallback** so a malformed variable
/// cannot silently disable a feature. That direction is not cosmetic:
/// `PRICES_SYNC_INTERVAL_HOURS=abc` parsing to nothing would switch the price
/// refresh off, which is the staleness the refresh exists to prevent.
#[derive(Debug, Clone, Copy, PartialEq)]
pub enum SettingDefault {
    /// A number, as declared.
    Number(f64),
    /// A flag, as declared.
    Bool(bool),
    /// Text, as declared.
    Text(&'static str),
    /// An environment variable seeding a number, with a fallback.
    EnvNumber {
        /// The variable name.
        var: &'static str,
        /// Used when the variable is unset or unreadable as a number.
        fallback: f64,
    },
}

impl SettingDefault {
    /// Resolve to a value, reading `env` only for the environment form.
    pub fn resolve(&self, env: &dyn Env) -> SettingValue {
        match self {
            Self::Number(n) => SettingValue::Number(*n),
            Self::Bool(b) => SettingValue::Bool(*b),
            Self::Text(s) => SettingValue::Text((*s).to_owned()),
            Self::EnvNumber { var, fallback } => {
                let parsed = env
                    .var(var)
                    .and_then(|raw| raw.trim().parse::<f64>().ok())
                    .filter(|value| value.is_finite());
                SettingValue::Number(parsed.unwrap_or(*fallback))
            }
        }
    }
}

/// One declaration: key, type, default, bounds, description, group.
///
/// `min`/`max` are in the unit the value is **validated** in — milliseconds for a
/// [`SettingKind::Duration`] — and [`SettingDefinition::unit`] only says how to
/// render it.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct SettingDefinition {
    /// The key, e.g. `auth.accessTokenTtl`.
    pub key: &'static str,
    /// The type.
    pub kind: SettingKind,
    /// The unit this duration is displayed in; `None` for non-durations.
    pub unit: Option<DurationUnit>,
    /// A human label for the dashboard.
    pub label: &'static str,
    /// The group the UI organises by.
    pub group: &'static str,
    /// One line on what this actually changes.
    pub description: &'static str,
    /// The default, possibly seeded from the environment.
    pub default: SettingDefault,
    /// Inclusive lower bound, in the validated unit.
    pub min: Option<f64>,
    /// Inclusive upper bound, in the validated unit.
    pub max: Option<f64>,
}

impl SettingDefinition {
    /// The default value, with `env` consulted for an env-seeded setting.
    pub fn default_value(&self, env: &dyn Env) -> SettingValue {
        self.default.resolve(env)
    }

    /// True for a duration, whose bounds and stored value are milliseconds.
    pub fn is_duration(&self) -> bool {
        self.kind == SettingKind::Duration
    }
}

#[cfg(test)]
mod tests;
