//! The **one** declaration list: key, type, default, bound, description, group.
//!
//! Ported from the `SETTINGS` object in
//! `apps/api/src/services/instance-settings.ts`, and it matches the table in
//! `AGENTS.md` §8 row for row. Adding a setting means adding an entry here and
//! reading it from a [`super::Snapshot`]; there is no second list to keep in sync,
//! and the API and the UI are both generated from this one.
//!
//! ## Every bound is in the validated unit
//!
//! A [`super::SettingKind::Duration`] is bounded in **milliseconds**. The `unit`
//! field says only how the form displays it, and reading a bound as the display
//! unit is the mistake that once declared a maximum of `720` next to a `24h`
//! default and made both session lifetimes unsettable.
//!
//! ## What is here, and what is not
//!
//! Fifteen settings, and each one is a runtime preference an operator may
//! reasonably change at 3am. Deliberately absent: `routing.maxRetries` (it bounds
//! what routing may *ask for* — a validation invariant of the routing config, not
//! a preference), protocol facts, algorithmic constants and every secret.

use super::{DurationUnit, SettingDefault, SettingDefinition, SettingKind};

/// Directive: ms.
const MS: Option<DurationUnit> = Some(DurationUnit::Ms);
/// Directive: hours.
const HOURS: Option<DurationUnit> = Some(DurationUnit::Hours);
/// Directive: days.
const DAYS: Option<DurationUnit> = Some(DurationUnit::Days);

// The registry entry IS the argument list: a spec struct would double every declaration's
// line count without adding a distinction, and this helper exists only so the table below
// reads as a table.
#[allow(clippy::too_many_arguments)]
const fn duration(
    key: &'static str,
    unit: Option<DurationUnit>,
    label: &'static str,
    group: &'static str,
    description: &'static str,
    default: SettingDefault,
    min: f64,
    max: f64,
) -> SettingDefinition {
    SettingDefinition {
        key,
        kind: SettingKind::Duration,
        unit,
        label,
        group,
        description,
        default,
        min: Some(min),
        max: Some(max),
    }
}

const fn number(
    key: &'static str,
    label: &'static str,
    group: &'static str,
    description: &'static str,
    default: SettingDefault,
    min: f64,
    max: f64,
) -> SettingDefinition {
    SettingDefinition {
        key,
        kind: SettingKind::Number,
        unit: None,
        label,
        group,
        description,
        default,
        min: Some(min),
        max: Some(max),
    }
}

/// Every declared setting, in registry order.
///
/// A `const` slice, not a map: iteration order is the UI's group order and does not
/// depend on a hash seed, and a duplicate key is caught by a test rather than by a
/// silently shadowed entry.
pub const SETTINGS: &[SettingDefinition] = &[
    duration(
        "auth.accessTokenTtl",
        HOURS,
        "Access token lifetime",
        "Sessions",
        "How long a dashboard session's access token stays valid before it is renewed.",
        SettingDefault::Number(86_400_000.0),
        3_600_000.0,
        2_592_000_000.0,
    ),
    duration(
        "auth.refreshTokenTtl",
        DAYS,
        "Refresh token lifetime",
        "Sessions",
        "How long a session can renew itself before the user has to sign in again.",
        SettingDefault::Number(604_800_000.0),
        86_400_000.0,
        31_536_000_000.0,
    ),
    duration(
        "auth.sessionRetention",
        DAYS,
        "Session history retention",
        "Sessions",
        "How long a sign-in stays visible on the Account page. 0 keeps every record.",
        // Longer than the refresh token's 7 days on purpose: the list exists to look
        // back at a sign-out after the session itself expired.
        SettingDefault::Number(7_776_000_000.0),
        0.0,
        // The ceiling has to clear the 90d default, or the default fails its own
        // validation — the exact bug that made this key unsettable.
        31_536_000_000.0,
    ),
    duration(
        "accounts.quarantineMs",
        MS,
        "Account quarantine",
        "Accounts",
        "How long an account is benched after repeated provider failures.",
        SettingDefault::EnvNumber {
            var: "ACCOUNT_QUARANTINE_MS",
            fallback: 120_000.0,
        },
        1_000.0,
        86_400_000.0,
    ),
    duration(
        "routing.latencyTtlMs",
        MS,
        "Latency memory",
        "Routing",
        "How long a measured provider latency keeps influencing cost and latency ordering.",
        SettingDefault::Number(60_000.0),
        1_000.0,
        3_600_000.0,
    ),
    number(
        "gateway.maxInflight",
        "Concurrent requests",
        "Gateway",
        // The description used to say "0 means no limit" while the reader turned 0
        // into 256. The wording now matches the reader.
        "Generation requests allowed in flight at once. Empty or 0 means the default cap of 256.",
        SettingDefault::EnvNumber {
            var: "GATEWAY_MAX_INFLIGHT",
            fallback: 0.0,
        },
        0.0,
        10_000.0,
    ),
    number(
        "gateway.maxBodyMb",
        "Maximum request size (MB)",
        "Gateway",
        "Requests larger than this are refused before the body is read. nginx enforces the same at the edge.",
        SettingDefault::EnvNumber {
            var: "GATEWAY_MAX_BODY_MB",
            fallback: 25.0,
        },
        1.0,
        512.0,
    ),
    duration(
        "webSearch.timeoutMs",
        MS,
        "Web search timeout",
        "Web search",
        "How long to wait for the search backend before giving up.",
        SettingDefault::Number(12_000.0),
        500.0,
        120_000.0,
    ),
    number(
        "webSearch.maxResults",
        "Web search results",
        "Web search",
        "How many results are fed back to the model.",
        SettingDefault::Number(8.0),
        1.0,
        50.0,
    ),
    duration(
        "webhooks.expiryWindowMs",
        HOURS,
        "Webhook replay window",
        "Webhooks",
        "How long a signed webhook delivery stays acceptable, which bounds replay.",
        SettingDefault::Number(86_400_000.0),
        60_000.0,
        604_800_000.0,
    ),
    duration(
        "oidc.metadataTtlMs",
        MS,
        "OIDC metadata cache",
        "Single sign-on",
        "How long the provider's discovery document is reused.",
        SettingDefault::Number(3_600_000.0),
        60_000.0,
        86_400_000.0,
    ),
    duration(
        "oidc.jwksTtlMs",
        MS,
        "OIDC key cache",
        "Single sign-on",
        "How long signing keys are reused. A shorter window follows a rotation sooner.",
        SettingDefault::Number(1_800_000.0),
        60_000.0,
        86_400_000.0,
    ),
    duration(
        "oidc.ticketTtlMs",
        MS,
        "SSO ticket lifetime",
        "Single sign-on",
        "How long the single-use ticket from the callback stays exchangeable.",
        SettingDefault::Number(60_000.0),
        5_000.0,
        600_000.0,
    ),
    number(
        "prices.syncIntervalHours",
        "Price refresh interval (hours)",
        "Pricing",
        "How stale the models.dev snapshot may get. 0 disables the refresh entirely, including its outbound calls.",
        SettingDefault::EnvNumber {
            var: "PRICES_SYNC_INTERVAL_HOURS",
            fallback: 24.0,
        },
        0.0,
        720.0,
    ),
    number(
        "audit.maxPending",
        "Audit queue depth",
        "Audit",
        "Audit entries held in memory before the oldest are dropped.",
        SettingDefault::Number(1_000.0),
        100.0,
        100_000.0,
    ),
];

/// How many settings the registry declares.
pub const REGISTRY_LEN: usize = SETTINGS.len();

/// The declaration for `key`, or `None` when the key is not a setting.
///
/// An unknown key is how a typo in a patch is caught before it reaches the
/// database, so this returns `Option` rather than inventing a definition.
pub fn definition(key: &str) -> Option<&'static SettingDefinition> {
    SETTINGS.iter().find(|entry| entry.key == key)
}

/// Every declaration, in registry order.
pub fn definitions() -> &'static [SettingDefinition] {
    SETTINGS
}

#[cfg(test)]
mod tests;
