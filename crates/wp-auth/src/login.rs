//! The login ordering: captcha → password → second factor.
//!
//! Ported from the body of `POST /auth/login` in `apps/api/src/routes/auth.ts`, and
//! the order is the whole point of this module — it is not a preference, and each
//! position has a reason `AGENTS.md` §7 states:
//!
//! 1. **Captcha first**, because bcrypt at cost 12 is *deliberately* expensive. A
//!    password-first order lets anyone spend this server's CPU on unverified
//!    requests, which is the exact load the captcha exists to refuse. It also keeps
//!    the answer honest: a refused captcha says nothing about whether the
//!    credentials would have been right.
//! 2. **Password second**, and only then is the account looked up for a second
//!    factor.
//! 3. **2FA third**, because answering "that account needs a code" to a caller who
//!    has not proved the password confirms, to anyone who guesses an email address,
//!    which accounts have 2FA on. The check costs nothing here, so the disclosure is
//!    free to avoid.
//!
//! ## Everything is behind a seam
//!
//! The captcha calls out to Cap and the account lookup is a database read, so both
//! arrive as trait objects. That is what lets the ordering be tested at all: the test
//! passes a spy that records the stages it was asked for, and the assertion is the
//! **sequence**, not the outcome.
//!
//! ## One answer for every credential failure
//!
//! An unknown email, a wrong password and an SSO account with no password all answer
//! `LOGIN_FAILED`. Telling them apart would turn the login form into an account
//! directory, and the user's next action is identical in all three cases.

use crate::captcha::{self, CaptchaConfig, CaptchaGate, CaptchaRejectionCode, CaptchaVerifier};
use crate::password::{is_local_password_hash, verify_password, PasswordVerdict};
use crate::totp;
use crate::BoxFuture;

/// One step of the login, reported as it is reached.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum LoginStage {
    /// The human check.
    Captcha,
    /// The password comparison, and the account read that precedes it.
    Password,
    /// The TOTP or recovery code.
    SecondFactor,
}

/// A login attempt, as submitted.
#[derive(Debug, Clone, Copy)]
pub struct LoginInput<'a> {
    /// Submitted email address.
    pub email: &'a str,
    /// Submitted password.
    pub password: &'a str,
    /// The Cap token, when this instance has a captcha configured.
    pub captcha_token: Option<&'a str>,
    /// The TOTP or recovery code, when the account has a second factor.
    pub code: Option<&'a str>,
}

/// The columns of a user row that login decides with.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AccountSnapshot {
    /// Row id.
    pub user_id: String,
    /// The digest, or the `sso:<random>` placeholder.
    pub password_hash: String,
    /// Whether a code is required. Only true after a code was accepted.
    pub two_factor_enabled: bool,
    /// The TOTP secret, base32, unpadded.
    pub two_factor_secret: Option<String>,
    /// Stored recovery codes.
    pub backup_codes: Vec<String>,
}

/// The account reads and writes login needs.
pub trait AccountStore: Send + Sync {
    /// The account for an email address, looked up case-sensitively as the unique
    /// column stores it.
    fn find_by_email<'a>(&'a self, email: &'a str) -> BoxFuture<'a, Option<AccountSnapshot>>;

    /// Spend a recovery code, returning how many are left. `None` when nothing
    /// matched, so a spent code cannot be replayed.
    fn spend_backup_code<'a>(
        &'a self,
        user_id: &'a str,
        submitted: &'a str,
    ) -> BoxFuture<'a, Option<usize>>;
}

/// Everything one login needs, gathered so [`authenticate`] takes two arguments.
pub struct LoginContext<'a> {
    /// The captcha configuration, or `None` when the check is off.
    pub captcha: Option<&'a CaptchaConfig>,
    /// The verifier that spends a Cap token.
    pub verifier: &'a dyn CaptchaVerifier,
    /// The account store.
    pub accounts: &'a dyn AccountStore,
    /// Called once per stage reached, in order. The ordering test is its reader.
    pub trace: &'a dyn Fn(LoginStage),
}

/// Why a login did not complete.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum LoginError {
    /// The human check refused. Carries the reason, so 400 and 503 stay distinct.
    Captcha(CaptchaRejectionCode),
    /// Unknown email, wrong password, or an account with no password.
    InvalidCredentials,
    /// A code is required (`missing`) or the submitted one is wrong.
    TwoFactorRequired {
        /// True when no code was submitted at all.
        missing: bool,
    },
    /// 2FA is on but the secret is gone: a state an operator has to clear.
    TwoFactorMisconfigured,
}

impl LoginError {
    /// The stable machine code, matching the TS router's codes.
    #[must_use]
    pub const fn code(self) -> &'static str {
        match self {
            Self::Captcha(reason) => reason.code(),
            Self::InvalidCredentials => "LOGIN_FAILED",
            Self::TwoFactorRequired { .. } => "TWO_FACTOR_REQUIRED",
            Self::TwoFactorMisconfigured => "TWO_FACTOR_MISCONFIGURED",
        }
    }

    /// The status: 400 for a solvable captcha, 503 for an unavailable one, 401 for
    /// every credential and second-factor answer.
    #[must_use]
    pub const fn status(self) -> u16 {
        match self {
            Self::Captcha(reason) => reason.status(),
            Self::InvalidCredentials
            | Self::TwoFactorRequired { .. }
            | Self::TwoFactorMisconfigured => 401,
        }
    }

    /// The sentence the client shows.
    #[must_use]
    pub const fn message(self) -> &'static str {
        match self {
            Self::Captcha(reason) => reason.message(),
            Self::InvalidCredentials => "Invalid credentials",
            Self::TwoFactorRequired { missing: true } => {
                "Enter the 6-digit code from your authenticator app to finish signing in."
            }
            Self::TwoFactorRequired { missing: false } => {
                "That code is not valid. Check your authenticator app and try again."
            }
            Self::TwoFactorMisconfigured => {
                "Two-factor is switched on for this account but the secret is missing. An operator has to reset it."
            }
        }
    }
}

/// A completed login.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LoginSuccess {
    /// The authenticated user.
    pub user_id: String,
    /// Set when a recovery code was spent, with how many remain.
    ///
    /// The last warning a user gets before running out, and it is invisible until
    /// they try to use one.
    pub backup_codes_left: Option<usize>,
}

/// Run the three stages in order.
pub async fn authenticate(
    ctx: &LoginContext<'_>,
    input: &LoginInput<'_>,
    now_ms: i64,
) -> Result<LoginSuccess, LoginError> {
    // ── 1. Human check. Before the password, because bcrypt is the expensive part.
    if ctx.captcha.is_some() {
        (ctx.trace)(LoginStage::Captcha);
    }
    let gate = captcha::gate(ctx.captcha, input.captcha_token, ctx.verifier).await;
    if let CaptchaGate::Reject(reason) = gate {
        return Err(LoginError::Captcha(reason));
    }

    // ── 2. Password. Unknown email and wrong password answer identically.
    (ctx.trace)(LoginStage::Password);
    let account = ctx.accounts.find_by_email(input.email).await.ok_or(LoginError::InvalidCredentials)?;
    // An SSO account holds `sso:<random>` in a NOT NULL column, so "there is a hash"
    // is exactly the accounts with no password. Answering differently here would
    // confirm which accounts are SSO, so it folds into the same failure.
    if !is_local_password_hash(&account.password_hash)
        || verify_password(&account.password_hash, input.password) != PasswordVerdict::Valid
    {
        return Err(LoginError::InvalidCredentials);
    }

    // ── 3. Second factor, only now that the password is proven.
    if !account.two_factor_enabled {
        return Ok(LoginSuccess { user_id: account.user_id, backup_codes_left: None });
    }
    (ctx.trace)(LoginStage::SecondFactor);
    let Some(secret) = account.two_factor_secret.as_deref() else {
        // Fail closed: 2FA was switched on and the secret is gone, so this account
        // cannot prove itself. Downgrading it to password-only silently would be
        // worse than refusing.
        return Err(LoginError::TwoFactorMisconfigured);
    };
    let submitted = input.code.unwrap_or("").trim();
    if submitted.is_empty() {
        return Err(LoginError::TwoFactorRequired { missing: true });
    }
    if totp::verify_code(secret, submitted, now_ms) {
        return Ok(LoginSuccess { user_id: account.user_id, backup_codes_left: None });
    }
    // Not a TOTP match, so try a recovery code — the path for a user whose phone is
    // gone. Spending it is what makes it single-use.
    match ctx.accounts.spend_backup_code(&account.user_id, submitted).await {
        Some(left) => Ok(LoginSuccess { user_id: account.user_id, backup_codes_left: Some(left) }),
        None => Err(LoginError::TwoFactorRequired { missing: false }),
    }
}

#[cfg(test)]
mod tests;
