//! The login ordering, tested with spies that record the stage sequence.

use super::*;
use crate::captcha::{CaptchaOutcome, DEFAULT_ENDPOINT};
use crate::password::sso_placeholder;
use crate::test_support::block_on;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};

const NOW_MS: i64 = 1_700_000_000_000;

#[derive(Default)]
struct Spy {
    stages: Arc<Mutex<Vec<LoginStage>>>,
    captcha_calls: AtomicUsize,
    account_lookups: AtomicUsize,
    backup_calls: AtomicUsize,
    account: Option<AccountSnapshot>,
    captcha_answer: Option<CaptchaOutcome>,
    backup_left: Option<usize>,
}

impl CaptchaVerifier for Spy {
    fn verify<'a>(&'a self, _token: &'a str) -> BoxFuture<'a, CaptchaOutcome> {
        Box::pin(async move {
            self.captcha_calls.fetch_add(1, Ordering::SeqCst);
            self.captcha_answer.unwrap_or(CaptchaOutcome::Ok)
        })
    }
}

impl AccountStore for Spy {
    fn find_by_email<'a>(&'a self, _email: &'a str) -> BoxFuture<'a, Option<AccountSnapshot>> {
        Box::pin(async move {
            self.account_lookups.fetch_add(1, Ordering::SeqCst);
            self.account.clone()
        })
    }

    fn spend_backup_code<'a>(
        &'a self,
        _user_id: &'a str,
        submitted: &'a str,
    ) -> BoxFuture<'a, Option<usize>> {
        Box::pin(async move {
            self.backup_calls.fetch_add(1, Ordering::SeqCst);
            // A recovery code is spent only when it matches one that is stored, so
            // a wrong six-digit guess cannot report a successful recovery.
            let stored = self
                .account
                .as_ref()
                .is_some_and(|account| account.backup_codes.iter().any(|code| crate::totp::backup_code_matches(code, submitted)));
            if stored {
                self.backup_left
            } else {
                None
            }
        })
    }
}

impl Spy {
    fn recording() -> Self {
        Self::default()
    }

    fn stages(&self) -> Vec<LoginStage> {
        self.stages.lock().expect("mutex").clone()
    }

    fn context<'a>(
        &'a self,
        captcha: Option<&'a CaptchaConfig>,
        trace: &'a dyn Fn(LoginStage),
    ) -> LoginContext<'a> {
        LoginContext { captcha, verifier: self, accounts: self, trace }
    }
}

fn account(password: &str) -> AccountSnapshot {
    AccountSnapshot {
        user_id: "u1".into(),
        password_hash: password.into(),
        two_factor_enabled: false,
        two_factor_secret: None,
        backup_codes: Vec::new(),
    }
}

fn captcha_config() -> CaptchaConfig {
    CaptchaConfig {
        site_key: "site".into(),
        secret_key: "sk".into(),
        endpoint: DEFAULT_ENDPOINT.into(),
    }
}

fn input<'a>(password: &'a str, code: Option<&'a str>) -> LoginInput<'a> {
    LoginInput { email: "a@b.co", password, captcha_token: Some("cap"), code }
}

fn trace_into(spy_stages: &Mutex<Vec<LoginStage>>) -> impl Fn(LoginStage) + '_ {
    move |stage| spy_stages.lock().expect("mutex").push(stage)
}

/// The invariant, and its shape: the sequence of stages a sign-in walks, not just
/// its result. Two-factor last, password in the middle, captcha first.
#[test]
fn the_login_order_is_captcha_then_password_then_second_factor() {
    let digest = crate::password::hash_password("correct horse battery").expect("hash");
    let spy = Spy {
        account: Some(AccountSnapshot {
            two_factor_enabled: true,
            two_factor_secret: Some(totp::generate_secret(totp::SECRET_BYTES)),
            ..account(&digest)
        }),
        ..Spy::recording()
    };
    let config = captcha_config();
    let trace = trace_into(&spy.stages);
    let ctx = spy.context(Some(&config), &trace);
    let outcome = block_on(authenticate(&ctx, &input("correct horse battery", None), NOW_MS));
    assert_eq!(outcome, Err(LoginError::TwoFactorRequired { missing: true }));
    assert_eq!(
        spy.stages(),
        vec![LoginStage::Captcha, LoginStage::Password, LoginStage::SecondFactor],
        "the order itself is the invariant"
    );
    assert_eq!(spy.captcha_calls.load(Ordering::SeqCst), 1);
    assert_eq!(spy.account_lookups.load(Ordering::SeqCst), 1);
}

/// A refused human check must not cost a bcrypt comparison — that is the reason
/// the captcha is first, made observable: the account is never even read.
#[test]
fn no_password_is_compared_until_the_captcha_passes() {
    let digest = crate::password::hash_password("correct horse battery").expect("hash");
    let spy = Spy {
        account: Some(account(&digest)),
        captcha_answer: Some(CaptchaOutcome::Unavailable),
        ..Spy::recording()
    };
    let config = captcha_config();
    let trace = trace_into(&spy.stages);
    let ctx = spy.context(Some(&config), &trace);
    let outcome = block_on(authenticate(&ctx, &input("correct horse battery", None), NOW_MS));
    assert_eq!(
        outcome,
        Err(LoginError::Captcha(CaptchaRejectionCode::Unavailable))
    );
    assert_eq!(outcome.expect_err("refused").status(), 503);
    assert_eq!(spy.stages(), vec![LoginStage::Captcha]);
    assert_eq!(spy.account_lookups.load(Ordering::SeqCst), 0);
}

/// A wrong password must not disclose that the account has 2FA on, and must not
/// reach the second-factor stage at all.
#[test]
fn a_wrong_password_never_reveals_that_the_account_has_two_factor() {
    let digest = crate::password::hash_password("correct horse battery").expect("hash");
    let spy = Spy {
        account: Some(AccountSnapshot {
            two_factor_enabled: true,
            two_factor_secret: Some(totp::generate_secret(totp::SECRET_BYTES)),
            ..account(&digest)
        }),
        ..Spy::recording()
    };
    let trace = trace_into(&spy.stages);
    let config = captcha_config();
    let ctx = spy.context(Some(&config), &trace);
    let outcome = block_on(authenticate(&ctx, &input("wrong password", Some("123456")), NOW_MS));
    assert_eq!(outcome, Err(LoginError::InvalidCredentials));
    assert_eq!(outcome.expect_err("refused").code(), "LOGIN_FAILED");
    assert_eq!(spy.stages(), vec![LoginStage::Captcha, LoginStage::Password]);
    assert_eq!(spy.backup_calls.load(Ordering::SeqCst), 0);
}

/// An SSO account has no password to compare, and an unknown email is the same
/// answer: the form must not become an account directory.
#[test]
fn an_sso_account_and_an_unknown_email_answer_like_a_wrong_password() {
    let spy = Spy {
        account: Some(account(&sso_placeholder())),
        ..Spy::recording()
    };
    let trace = trace_into(&spy.stages);
    let ctx = spy.context(None, &trace);
    assert_eq!(
        block_on(authenticate(&ctx, &input("anything", None), NOW_MS)),
        Err(LoginError::InvalidCredentials)
    );

    let empty = Spy::recording();
    let trace = trace_into(&empty.stages);
    let ctx = empty.context(None, &trace);
    assert_eq!(
        block_on(authenticate(&ctx, &input("anything", None), NOW_MS)),
        Err(LoginError::InvalidCredentials)
    );
    // No captcha configured means no captcha stage, and no verifier call.
    assert_eq!(empty.stages(), vec![LoginStage::Password]);
    assert_eq!(empty.captcha_calls.load(Ordering::SeqCst), 0);
}

/// A working code completes the login; a recovery code completes it once and
/// reports the remainder.
#[test]
fn a_second_factor_completes_the_login_once() {
    let digest = crate::password::hash_password("correct horse battery").expect("hash");
    let secret = totp::generate_secret(totp::SECRET_BYTES);
    let code = totp::current_code(&secret, NOW_MS).expect("code");
    let spy = Spy {
        account: Some(AccountSnapshot {
            two_factor_enabled: true,
            two_factor_secret: Some(secret),
            backup_codes: vec!["ABCDE-FGHJK".into()],
        ..account(&digest)
        }),
        backup_left: Some(9),
        ..Spy::recording()
    };
    let trace = trace_into(&spy.stages);
    let ctx = spy.context(None, &trace);
    let success = block_on(authenticate(&ctx, &input("correct horse battery", Some(&code)), NOW_MS))
        .expect("a valid code signs in");
    assert_eq!(success.backup_codes_left, None);
    assert_eq!(spy.backup_calls.load(Ordering::SeqCst), 0);

    let spent = block_on(authenticate(
        &ctx,
        &input("correct horse battery", Some("ABCDE-FGHJK")),
        NOW_MS,
    ))
    .expect("a recovery code signs in");
    assert_eq!(spent.backup_codes_left, Some(9));

    let refused = block_on(authenticate(&ctx, &input("correct horse battery", Some("000000")), NOW_MS));
    assert_eq!(refused, Err(LoginError::TwoFactorRequired { missing: false }));
}

/// 2FA switched on with no secret is a state an operator has to clear; failing
/// closed is the only defensible reading.
#[test]
fn two_factor_enabled_without_a_secret_fails_closed() {
    let digest = crate::password::hash_password("correct horse battery").expect("hash");
    let spy = Spy {
        account: Some(AccountSnapshot {
            two_factor_enabled: true,
            two_factor_secret: None,
            ..account(&digest)
        }),
        ..Spy::recording()
    };
    let trace = trace_into(&spy.stages);
    let ctx = spy.context(None, &trace);
    let outcome = block_on(authenticate(&ctx, &input("correct horse battery", None), NOW_MS));
    assert_eq!(outcome, Err(LoginError::TwoFactorMisconfigured));
    assert_eq!(outcome.expect_err("closed").status(), 401);
}
