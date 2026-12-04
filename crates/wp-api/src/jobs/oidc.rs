//! The OIDC sweep: spent `OidcState` and `LoginTicket` rows.
//!
//! Both tables exist so SSO survives landing on another replica, and both are a replay
//! window once their row outlives its use: the state is deleted on use *and* on expiry,
//! but a flow the user abandoned leaves a row that only this sweep removes. A ticket is
//! single-use by a conditional update, so an expired one is dead weight rather than a
//! hole — it still should not accumulate for the lifetime of the database.
//!
//! The sweep itself belongs to `wp-auth` (`OidcSweeper`, over the two statements), which
//! is why this file is three lines of glue: the interval is the only decision here, and
//! keeping the SQL in one place is what stops the two ways of expiring a row from
//! disagreeing.

use crate::state::AppState;

/// Minutes between sweeps, matching the TypeScript's `OIDC_SWEEP_MINUTES`.
///
/// A spent state row is a replay window, so this is the one sweep where a long interval
/// is a security cost rather than untidiness. Fifteen minutes bounds it.
pub const INTERVAL_MINUTES: u64 = 15;

/// The environment variable that overrides [`INTERVAL_MINUTES`].
pub const ENV_VAR: &str = "OIDC_SWEEP_MINUTES";

/// One sweep, answering how many rows went.
pub async fn tick(state: &AppState) -> u64 {
    state.auth.oidc_sweeper.sweep(state.now_ms()).await
}

/// The configured interval, where `0` disables the sweep.
///
/// A disabled sweep is a documented state rather than an accident, so it is read here and
/// reported by the caller instead of being folded into the constant.
pub fn interval_minutes(raw: Option<&str>) -> u64 {
    raw.map(str::trim)
        .filter(|value| !value.is_empty())
        .and_then(|value| value.parse::<u64>().ok())
        .unwrap_or(INTERVAL_MINUTES)
}

#[cfg(test)]
mod tests;
