//! Signature, expiry and revocation, in that order, with the store that proves it.

use super::*;
use crate::session::SessionSnapshot;
use crate::test_support::block_on;
use crate::BoxFuture;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Mutex;

const NOW_MS: i64 = 1_700_000_000_000;

fn secret() -> JwtSecret {
    JwtSecret::from_secret("a-test-secret-that-is-long-enough").expect("valid")
}

fn token(session: Option<&str>, expires_at: i64) -> String {
    let claims = crate::claims::Claims {
        user_id: "u1".into(),
        session_id: session.map(str::to_owned),
        issued_at: 1_600_000_000,
        expires_at,
    };
    crate::jwt::sign(&secret(), &AccessClaims::new(claims).to_json().expect("json"))
}

fn refresh_token(session: Option<&str>, expires_at: i64) -> String {
    let claims = crate::claims::Claims {
        user_id: "u1".into(),
        session_id: session.map(str::to_owned),
        issued_at: 1_600_000_000,
        expires_at,
    };
    crate::jwt::sign(
        &secret(),
        &crate::claims::RefreshClaims::new(claims).to_json().expect("json"),
    )
}

struct Store {
    rows: Mutex<Vec<SessionSnapshot>>,
    finds: AtomicUsize,
}

impl Store {
    fn new(rows: Vec<SessionSnapshot>) -> Self {
        Self { rows: Mutex::new(rows), finds: AtomicUsize::new(0) }
    }
}

impl SessionStore for Store {
    fn find<'a>(&'a self, session_id: &'a str) -> BoxFuture<'a, Option<SessionSnapshot>> {
        Box::pin(async move {
            self.finds.fetch_add(1, Ordering::SeqCst);
            self.rows
                .lock()
                .expect("mutex")
                .iter()
                .find(|row| row.id == session_id)
                .cloned()
        })
    }

    fn touch<'a>(&'a self, _session_id: &'a str, _at_ms: i64) -> BoxFuture<'a, ()> {
        Box::pin(async {})
    }
}

fn live_row() -> SessionSnapshot {
    SessionSnapshot {
        id: "s1".into(),
        user_id: "u1".into(),
        revoked: false,
        last_used_at_ms: Some(NOW_MS),
    }
}

fn revoked_row() -> SessionSnapshot {
    SessionSnapshot { revoked: true, ..live_row() }
}

fn expired_at() -> i64 {
    NOW_MS / 1000 - 1
}

fn future_at() -> i64 {
    NOW_MS / 1000 + 3_600
}

/// The invariant: revocation is checked **inside** verification, so a token whose
/// session was revoked fails here — on the one call every surface makes.
#[test]
fn every_caller_inherits_the_revocation_check() {
    let cache = SessionCache::new();
    let store = Store::new(vec![live_row()]);
    let verifier = Verifier { secret: &secret(), cache: &cache, store: &store, now_ms: NOW_MS };
    let live = token(Some("s1"), future_at());
    let verified = block_on(verifier.verify(&live)).expect("a live session verifies");
    assert_eq!(verified.user_id, "u1");
    assert_eq!(verified.session_id.as_deref(), Some("s1"));

    // The same token, after the row is revoked, must stop working.
    *store.rows.lock().expect("mutex") = vec![revoked_row()];
    let fresh_cache = SessionCache::new();
    let verifier = Verifier {
        secret: &secret(),
        cache: &fresh_cache,
        store: &store,
        now_ms: NOW_MS,
    };
    assert_eq!(block_on(verifier.verify(&live)), Err(VerifyError::Revoked));
    assert_eq!(VerifyError::Revoked.code(), "SESSION_REVOKED");
    assert_eq!(VerifyError::Revoked.status(), 401);
}

/// Order matters for cost: a tampered or expired token must not reach the
/// database at all.
#[test]
fn a_bad_signature_or_an_expired_token_never_reads_a_session() {
    let store = Store::new(vec![live_row()]);

    let cache = SessionCache::new();
    let verifier = Verifier { secret: &secret(), cache: &cache, store: &store, now_ms: NOW_MS };
    let mut forged = token(Some("s1"), future_at());
    forged.replace_range(10..11, "x");
    assert_eq!(block_on(verifier.verify(&forged)), Err(VerifyError::Invalid));

    let cache = SessionCache::new();
    let verifier = Verifier { secret: &secret(), cache: &cache, store: &store, now_ms: NOW_MS };
    let expired = token(Some("s1"), expired_at());
    assert_eq!(block_on(verifier.verify(&expired)), Err(VerifyError::Expired));
    assert_eq!(store.finds.load(Ordering::SeqCst), 0, "no query for a rejected token");
}

/// The access TTL must mean something: a refresh token cannot be presented as an
/// access token, which the TypeScript accepted.
#[test]
fn a_refresh_token_is_not_an_access_token() {
    let cache = SessionCache::new();
    let store = Store::new(vec![live_row()]);
    let verifier = Verifier { secret: &secret(), cache: &cache, store: &store, now_ms: NOW_MS };
    assert_eq!(
        block_on(verifier.verify(&refresh_token(Some("s1"), future_at()))),
        Err(VerifyError::Invalid)
    );
    assert_eq!(store.finds.load(Ordering::SeqCst), 0);
}

/// A token minted before session rows existed stays valid: `None` is a value, and
/// refusing it would sign out a working session to enforce a rule that cannot be
/// satisfied.
#[test]
fn a_token_that_names_no_session_still_verifies() {
    let cache = SessionCache::new();
    let store = Store::new(Vec::new());
    let verifier = Verifier { secret: &secret(), cache: &cache, store: &store, now_ms: NOW_MS };
    let verified = block_on(verifier.verify(&token(None, future_at()))).expect("valid");
    assert_eq!(verified.session_id, None);
    assert_eq!(store.finds.load(Ordering::SeqCst), 0);
}

/// A token naming a session that does not exist (deleted account, another
/// replica's row) is refused rather than treated as session-less.
#[test]
fn a_claim_naming_a_missing_session_is_refused() {
    let cache = SessionCache::new();
    let store = Store::new(Vec::new());
    let verifier = Verifier { secret: &secret(), cache: &cache, store: &store, now_ms: NOW_MS };
    assert_eq!(
        block_on(verifier.verify(&token(Some("ghost"), future_at()))),
        Err(VerifyError::Revoked)
    );
}

/// The invariant's first case: a refresh token whose user was deleted must not mint
/// anything. A refresh token lives for a week, which is ample time for the account to go.
#[test]
fn a_deleted_user_cannot_refresh_a_session() {
    let cache = SessionCache::new();
    let store = Store::new(vec![live_row()]);
    let verifier = Verifier { secret: &secret(), cache: &cache, store: &store, now_ms: NOW_MS };
    let refresh = refresh_token(Some("s1"), future_at());
    assert_eq!(
        block_on(verifier.verify_refresh(&refresh, false)),
        Err(RefreshError::UserGone)
    );
    assert_eq!(RefreshError::UserGone.code(), "REFRESH_TOKEN_INVALID");
    assert_eq!(RefreshError::UserGone.status(), 401);
    // The same token works while the user still exists, so the refusal is the user and
    // not the token.
    assert!(block_on(verifier.verify_refresh(&refresh, true)).is_ok());
}

/// The invariant's second case: a revoked session must not renew, or "Revoke" only hides
/// a row until the browser refreshes.
#[test]
fn a_revoked_session_cannot_renew() {
    let cache = SessionCache::new();
    let store = Store::new(vec![revoked_row()]);
    let verifier = Verifier { secret: &secret(), cache: &cache, store: &store, now_ms: NOW_MS };
    assert_eq!(
        block_on(verifier.verify_refresh(&refresh_token(Some("s1"), future_at()), true)),
        Err(RefreshError::SessionRevoked)
    );
    assert_eq!(RefreshError::SessionRevoked.code(), "SESSION_REVOKED");
}

/// The invariant's third case, and the one that must **not** be tightened: a refresh token
/// with no `sessionId` predates session rows, so refusing it would sign out a working
/// session to enforce a rule that cannot be satisfied.
#[test]
fn a_refresh_token_without_a_session_claim_keeps_working() {
    let cache = SessionCache::new();
    let store = Store::new(Vec::new());
    let verifier = Verifier { secret: &secret(), cache: &cache, store: &store, now_ms: NOW_MS };
    let grant = block_on(verifier.verify_refresh(&refresh_token(None, future_at()), true))
        .expect("a pre-session token still refreshes");
    assert_eq!(grant.user_id, "u1");
    assert_eq!(grant.session_id, None);
    assert_eq!(store.finds.load(Ordering::SeqCst), 0, "no session claim means no read");
}

/// And the type claim: an access token presented at the refresh endpoint is refused, or a
/// leaked access token mints a session for ever.
#[test]
fn an_access_token_cannot_be_redeemed_as_a_refresh_token() {
    let cache = SessionCache::new();
    let store = Store::new(vec![live_row()]);
    let verifier = Verifier { secret: &secret(), cache: &cache, store: &store, now_ms: NOW_MS };
    assert_eq!(
        block_on(verifier.verify_refresh(&token(Some("s1"), future_at()), true)),
        Err(RefreshError::Invalid)
    );
    // Expired refresh tokens are refused too.
    assert_eq!(
        block_on(verifier.verify_refresh(&refresh_token(Some("s1"), expired_at()), true)),
        Err(RefreshError::Expired)
    );
}