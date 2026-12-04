//! **Invariant 4** (client disconnect) and **invariant 14** (the direct answer) for `/auth`,
//! plus the captcha probe's secrecy and the fail-closed became-unavailable path.

use super::*;
use wp_features::person::PersonContext;
use wp_auth::login::AccountSnapshot;
use crate::routes::public::harness::{app, get, post, seams, send};
use axum::http::StatusCode;
use std::sync::Mutex;
use wp_auth::login::AccountSnapshot;
use wp_auth::{BoxFuture, CaptchaConfig, CaptchaOutcome, CaptchaVerifier};

/// A captcha that answers whatever it was built with, recording that it was asked.
struct SparingCaptcha {
    asked: Mutex<usize>,
    outcome: CaptchaOutcome,
}

impl CaptchaVerifier for SparingCaptcha {
    fn verify<'a>(&'a self, _token: &'a str) -> BoxFuture<'a, CaptchaOutcome> {
        Box::pin(async move {
            *self.asked.lock().expect("lock") += 1;
            self.outcome
        })
    }
}

/// An account store that records every lookup, so the ordering is observable.
struct SpyAccounts {
    asked: Mutex<Vec<String>>,
    row: Option<AccountSnapshot>,
}

impl wp_auth::login::AccountStore for SpyAccounts {
    fn find_by_email<'a>(&'a self, email: &'a str) -> BoxFuture<'a, Option<AccountSnapshot>> {
        Box::pin(async move {
            self.asked.lock().expect("lock").push(email.to_owned());
            self.row.clone()
        })
    }

    fn spend_backup_code<'a>(
        &'a self,
        _user_id: &'a str,
        _submitted: &'a str,
    ) -> BoxFuture<'a, Option<usize>> {
        Box::pin(async { None })
    }
}

/// A populated 2FA account, for the ordering test.
fn two_factor_row() -> AccountSnapshot {
    AccountSnapshot {
        user_id: "user-1".to_owned(),
        // The bcrypt digest of "hunter2hunter2" is not needed: the password stage is what
        // must be *reached*, and a refusal there is the expected answer.
        password_hash: "$2b$12$not-a-real-digest".to_owned(),
        two_factor_enabled: true,
        two_factor_secret: Some("JBSWY3DPEHPK3PXP".to_owned()),
        backup_codes: Vec::new(),
    }
}

fn configured(state: &mut crate::state::AppState, outcome: CaptchaOutcome) -> Arc<SparingCaptcha> {
    let captcha = Arc::new(SparingCaptcha {
        asked: Mutex::new(0),
        outcome,
    });
    state.auth.captcha = captcha.clone();
    state.auth.captcha_config = Some(CaptchaConfig {
        site_key: "site".to_owned(),
        secret_key: "cap-secret-must-not-leak".to_owned(),
        endpoint: "http://cap".to_owned(),
    });
    captcha
}

/// **Invariant 11, stage one.** A refused captcha never reaches the password stage.
///
/// The assertion is the sequence: with a captcha that refuses, the account store is never
/// asked anything. Password-first would spend bcrypt cost 12 on unverified requests, which is
/// the exact load the captcha exists to refuse.
#[tokio::test]
async fn a_refused_captcha_never_reaches_the_password_stage() {
    let mut state = crate::wiring::testing::state();
    let captcha = configured(&mut state, CaptchaOutcome::Invalid);
    let accounts = Arc::new(SpyAccounts {
        asked: Mutex::new(Vec::new()),
        row: Some(two_factor_row()),
    });
    state.auth.account_store = accounts.clone();
    let response = send(
        &app(Arc::new(state), seams()),
        post(
            "/auth/login",
            &json!({ "email": "a@b.c", "password": "hunter2hunter2", "captchaToken": "tok" }),
            None,
        ),
    )
    .await;

    assert_eq!(*captcha.asked.lock().expect("lock"), 1, "the captcha was consulted");
    assert!(
        accounts.asked.lock().expect("lock").is_empty(),
        "the password stage must not run for an unverified request"
    );
    assert_eq!(response.status, StatusCode::BAD_REQUEST);
    assert_eq!(response.json()["error"]["code"], json!("CAPTCHA_FAILED"));
}

/// **Invariant 11, stage three.** With the password wrong, the answer is `LOGIN_FAILED` — it
/// does not say "a code is needed", because that would confirm which accounts have 2FA to
/// anyone who guesses an address.
#[tokio::test]
async fn a_wrong_password_never_confirms_that_the_account_has_two_factor() {
    let mut state = crate::wiring::testing::state();
    state.auth.account_store = Arc::new(SpyAccounts {
        asked: Mutex::new(Vec::new()),
        row: Some(two_factor_row()),
    });
    let response = send(
        &app(Arc::new(state), seams()),
        post("/auth/login", &json!({ "email": "a@b.c", "password": "wrong" }), None),
    )
    .await;
    assert_eq!(response.status, StatusCode::UNAUTHORIZED);
    assert_eq!(response.json()["error"]["code"], json!("LOGIN_FAILED"));
}

/// An unknown address answers exactly the same thing: the form must not be an account
/// directory.
#[tokio::test]
async fn an_unknown_address_is_indistinguishable_from_a_wrong_password() {
    let mut state = crate::wiring::testing::state();
    state.auth.account_store = Arc::new(SpyAccounts {
        asked: Mutex::new(Vec::new()),
        row: None,
    });
    let response = send(

/// **Invariant 11, the other half.** `POST /auth/register` refuses with 403 once any user
/// exists, so the first-run account is the only self-service one.
#[tokio::test]
async fn registration_is_refused_once_a_user_exists() {
    let state = Arc::new(crate::wiring::testing::state());
    let response = send(
        &app(state.clone(), one_user()),
        post(
            "/auth/register",
            &json!({ "email": "second@example.com", "password": "hunter2hunter2" }),
            None,
        ),
    )
    .await;
    assert_eq!(response.status, StatusCode::FORBIDDEN);
    assert_eq!(response.json()["error"]["code"], json!("REGISTRATION_DISABLED"));

    // And the setup probe says this instance is past setup, so the page shows a sign-in form.
    let probe = send(&app(state, one_user()), get("/auth/setup", None)).await;
    assert_eq!(probe.json()["data"]["needsSetup"], json!(false));
}

/// A failed user count is a 503, **not** "no users": a database blip must not open registration.
#[tokio::test]
async fn a_failed_user_count_closes_registration_instead_of_opening_it() {
    use crate::routes::public::seams::{Seams, UserView};
    use std::sync::Arc as StdArc;

    struct Unreadable;
    impl crate::routes::public::seams::Users for Unreadable {
        fn count(&self) -> BoxFuture<'_, Option<i64>> {
            Box::pin(async { None })
        }
        fn find(&self, _user_id: String) -> BoxFuture<'_, Option<UserView>> {
            Box::pin(async { None })
        }
        fn id_for_email(&self, _email: String) -> BoxFuture<'_, Option<String>> {
            Box::pin(async { None })
        }
        fn create(
            &self,
            _new: crate::routes::public::seams::NewUser,
        ) -> BoxFuture<'_, Result<String, String>> {
            Box::pin(async { Err("must not be reached".to_owned()) })
        }
        fn update_profile(
            &self,
            _user_id: String,
            _name: Option<String>,
            _email: Option<String>,
        ) -> BoxFuture<'_, Result<(), String>> {
            Box::pin(async { Ok(()) })
        }
        fn set_password(&self, _user_id: String, _hash: String) -> BoxFuture<'_, bool> {
            Box::pin(async { true })
        }
        fn set_two_factor(
            &self,
            _user_id: String,
            _enabled: bool,
            _secret: Option<String>,
            _codes: Option<Vec<String>>,
        ) -> BoxFuture<'_, bool> {
            Box::pin(async { true })
        }
    }

    let base = seams();
    let unreadable = StdArc::new(Seams {
        users: StdArc::new(Unreadable),
        sessions: base.sessions.clone(),
        keys: base.keys.clone(),
        configs: base.configs.clone(),
        settings: base.settings.clone(),
        people: base.people.clone(),
    });
    let state = Arc::new(crate::wiring::testing::state());
    let response = send(
        &app(state, unreadable),
        post(
            "/auth/register",
            &json!({ "email": "a@b.c", "password": "hunter2hunter2" }),
            None,
        ),
    )
    .await;
    assert_eq!(response.status, StatusCode::SERVICE_UNAVAILABLE);
    assert_eq!(response.json()["error"]["code"], json!("DATABASE_UNAVAILABLE"));
}

/// Seams whose user table holds one account, so registration is closed.
fn one_user() -> Arc<crate::routes::public::seams::Seams> {
    use crate::routes::public::seams::{Seams, UserView};

    struct OneUser;
    impl crate::routes::public::seams::Users for OneUser {
        fn count(&self) -> BoxFuture<'_, Option<i64>> {
            Box::pin(async { Some(1) })
        }
        fn find(&self, _user_id: String) -> BoxFuture<'_, Option<UserView>> {
            Box::pin(async { None })
        }
        fn id_for_email(&self, _email: String) -> BoxFuture<'_, Option<String>> {
            Box::pin(async { None })
        }
        fn create(
            &self,
            _new: crate::routes::public::seams::NewUser,
        ) -> BoxFuture<'_, Result<String, String>> {
            Box::pin(async { Err("registration must not reach storage".to_owned()) })
        }
        fn update_profile(
            &self,
            _user_id: String,
            _name: Option<String>,
            _email: Option<String>,
        ) -> BoxFuture<'_, Result<(), String>> {
            Box::pin(async { Ok(()) })
        }
        fn set_password(&self, _user_id: String, _hash: String) -> BoxFuture<'_, bool> {
            Box::pin(async { true })
        }
        fn set_two_factor(
            &self,
            _user_id: String,
            _enabled: bool,
            _secret: Option<String>,
            _codes: Option<Vec<String>>,
        ) -> BoxFuture<'_, bool> {
            Box::pin(async { true })
        }
    }

    let base = seams();
    Arc::new(Seams {
        users: Arc::new(OneUser),
        sessions: base.sessions.clone(),
        keys: base.keys.clone(),
        configs: base.configs.clone(),
        settings: base.settings.clone(),
        people: base.people.clone(),
    })
}

/// **Invariant 4, for `/auth`.** Signing out a token that predates session rows is a no-op
/// rather than a 401: the row it would revoke never existed.
#[tokio::test]
async fn signing_out_an_untracked_token_is_not_a_failure() {
    let state = Arc::new(crate::wiring::testing::state());
    let token = crate::wiring::testing::access_token(&state, "user-1", None, 3600);
    let response = send(&app(state, seams()), post("/auth/logout", &json!({}), Some(&token))).await;
    assert_eq!(response.status, StatusCode::OK);
    assert_eq!(response.json()["data"]["signedOut"], json!(true));
}