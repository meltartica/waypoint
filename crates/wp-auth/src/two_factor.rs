//! The second factor, in one place: what may flip the requirement, and when.
//!
//! Ported from `apps/api/src/services/second-factor.ts`. Two decisions there go
//! against the obvious implementation, and both are the reason a second factor is
//! worth having at all:
//!
//! 1. **Enabling requires a working code.** Setup mints a secret and stores it
//!    *without* switching the requirement on; only a code generated from that secret
//!    enables it. Without the proof, a mis-scanned secret locks the user out of the
//!    account they are configuring, and the mistake is invisible until the next
//!    sign-in — by which time they cannot get in to fix it.
//! 2. **Disabling requires a code too** (a TOTP code **or** a recovery code).
//!    Otherwise anyone who finds a browser already signed in, or walks up to an
//!    unlocked laptop, removes the second factor before setting their own password. A
//!    live session is not sufficient authority to remove one.
//!
//! Re-running setup is allowed and **overwrites the secret while leaving the
//! requirement alone**: someone who moved to a new phone needs to re-enrol, and
//! requiring a disable first would demand the secret they no longer have. Leaving
//! `two_factor_enabled` untouched is what stops that recovery path from silently
//! switching the factor off.
//!
//! Disabling **clears** the secret and the codes. A disabled account holding a usable
//! secret is a secret anyone who reads the column can re-enable — and a database dump
//! is exactly what reads the column.

use wp_db::JsonColumn;

use crate::totp;

/// How many single-use recovery codes a new setup receives.
pub const BACKUP_CODE_COUNT: usize = 10;

/// What the Account page is told about 2FA. Never includes the secret.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct TwoFactorState {
    /// Whether a code is required at sign-in.
    pub enabled: bool,
    /// Whether a secret is stored (setup started, or already finished).
    pub has_secret: bool,
    /// How many recovery codes are left.
    pub backup_codes_left: usize,
}

/// The stored recovery codes, defensively.
///
/// The column is JSON, so anything could be in it — a string, an object, a hand
/// written row. A caller that assumed `Vec<String>` and indexed it would panic inside
/// a sign-in, so the shape is normalised here and every reader goes through this.
#[must_use]
pub fn read_backup_codes(stored: &JsonColumn<Vec<String>>) -> Vec<String> {
    stored
        .value()
        .map(|codes| codes.iter().filter(|code| !code.is_empty()).cloned().collect())
        .unwrap_or_default()
}

/// Describe the state.
#[must_use]
pub fn describe(
    enabled: bool,
    secret: Option<&str>,
    stored: &JsonColumn<Vec<String>>,
) -> TwoFactorState {
    TwoFactorState {
        enabled,
        has_secret: secret.is_some_and(|value| !value.is_empty()),
        backup_codes_left: read_backup_codes(stored).len(),
    }
}

/// The column writes a setup produces.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SetupUpdate {
    /// The new secret to store.
    pub secret: String,
    /// The requirement, carried through unchanged.
    pub enabled: bool,
}

/// Begin setup: store a new secret **without** touching the requirement.
#[must_use]
pub fn begin_setup(enabled_now: bool, secret: String) -> SetupUpdate {
    SetupUpdate { secret, enabled: enabled_now }
}

/// What finishing setup did.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum EnableOutcome {
    /// The code proved the secret: enable, with these fresh recovery codes.
    Enabled {
        /// The ten new codes, the only time they are ever readable.
        codes: Vec<String>,
    },
    /// No secret was stored, so there is nothing to prove.
    NoSecret,
    /// The submitted code does not belong to the stored secret.
    InvalidCode,
}

/// Finish setup: the submitted code proves the secret was read correctly.
///
/// Recovery codes are **regenerated** on every successful enable, never preserved: a
/// setup that started over is a setup whose old codes may have been written down or
/// photographed somewhere the user no longer controls, and keeping them would let
/// codes from a previous device keep working.
#[must_use]
pub fn enable(secret: Option<&str>, code: &str, now_ms: i64) -> EnableOutcome {
    let Some(secret) = secret.filter(|value| !value.is_empty()) else {
        return EnableOutcome::NoSecret;
    };
    if !totp::verify_code(secret, code, now_ms) {
        return EnableOutcome::InvalidCode;
    }
    EnableOutcome::Enabled {
        codes: totp::generate_backup_codes(BACKUP_CODE_COUNT),
    }
}

/// What disabling did.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum DisableOutcome {
    /// Switched off. The caller must write both clears: the secret is a bearer
    /// credential, and a disabled account holding one can be re-enabled by whoever
    /// reads the column.
    Disabled {
        /// Write SQL `NULL` to the secret column.
        clear_secret: bool,
        /// Write SQL `NULL` to the codes column.
        clear_codes: bool,
        /// How many recovery codes were left when the factor was removed.
        backup_codes_left: usize,
    },
    /// No secret, so nothing to switch off.
    NoSecret,
    /// Neither the TOTP code nor a recovery code matched.
    InvalidCode,
}

/// Switch 2FA off, having proved one code.
#[must_use]
pub fn disable(
    secret: Option<&str>,
    stored: &JsonColumn<Vec<String>>,
    code: &str,
    now_ms: i64,
) -> DisableOutcome {
    let Some(secret) = secret.filter(|value| !value.is_empty()) else {
        return DisableOutcome::NoSecret;
    };
    let codes = read_backup_codes(stored);
    // A recovery code is an accepted proof: the alternative is a user whose phone
    // died and who cannot switch off a factor they can no longer produce.
    let remaining = if totp::verify_code(secret, code, now_ms) {
        Some(codes.len())
    } else {
        consume_backup_code(&codes, code).map(|left| left.len())
    };
    match remaining {
        Some(left) => DisableOutcome::Disabled {
            clear_secret: true,
            clear_codes: true,
            backup_codes_left: left,
        },
        None => DisableOutcome::InvalidCode,
    }
}

/// Spend a recovery code, returning what is left.
///
/// The code is removed as it is used, so it cannot be replayed — that is the entire
/// value of calling them single-use. `Some(remaining)` is returned even when the list
/// becomes empty, so "no codes left" and "never had any" stay distinguishable.
#[must_use]
pub fn consume_backup_code(stored: &[String], submitted: &str) -> Option<Vec<String>> {
    if stored.is_empty() {
        return None;
    }
    let kept: Vec<String> = stored
        .iter()
        .filter(|code| !totp::backup_code_matches(code, submitted))
        .cloned()
        .collect();
    if kept.len() == stored.len() {
        return None;
    }
    Some(kept)
}

#[cfg(test)]
mod tests;
