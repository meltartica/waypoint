//! The single-use login ticket.
//!
//! Ported from `issueLoginTicket` / `redeemLoginTicket` in
//! `apps/api/src/services/oidc.ts`.
//!
//! ## Why a ticket exists at all
//!
//! The SSO callback runs on the **server**, so it holds a freshly minted dashboard
//! session and has to hand it to a browser it cannot directly answer. Putting the tokens
//! in the redirect URL would write them into the browser's history, the access log and
//! every referrer header the dashboard later sends. So the URL carries an opaque ticket,
//! and the dashboard exchanges it over XHR for the real tokens — **once**, within a
//! minute.
//!
//! ## Why the claim is a conditional update
//!
//! Reading the row and then writing `used_at` lets two simultaneous exchanges both read
//! "unused" and both succeed. [`TicketStore::claim`] is therefore one statement that only
//! wins while `used_at IS NULL`, and a lost race answers `false` — which the caller must
//! treat exactly like an expired ticket.

use base64::Engine as _;
use rand::RngCore;

use crate::BoxFuture;

/// How long a ticket stays redeemable.
pub const TICKET_TTL_MS: i64 = 60_000;

/// How many random bytes the ticket holds.
pub const TICKET_BYTES: usize = 32;

/// A ticket about to be written.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LoginTicket {
    /// The opaque value that travels in the URL.
    pub ticket: String,
    /// The user the login resolved to.
    pub user_id: String,
    /// When it stops being redeemable, Unix milliseconds.
    pub expires_at_ms: i64,
}

/// A ticket read back from the table.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TicketSnapshot {
    /// Row id, which the conditional claim conditions on.
    pub id: String,
    /// The opaque ticket.
    pub ticket: String,
    /// The user the login resolved to.
    pub user_id: String,
    /// When it stops being redeemable, Unix milliseconds.
    pub expires_at_ms: i64,
    /// Non-null once redeemed.
    pub used_at_ms: Option<i64>,
}

impl TicketSnapshot {
    /// True when this ticket may still be exchanged.
    #[must_use]
    pub fn is_redeemable(&self, now_ms: i64) -> bool {
        self.used_at_ms.is_none() && self.expires_at_ms > now_ms
    }
}

/// The ticket rows, implemented by the wiring crate over `wp_db`.
pub trait TicketStore: Send + Sync {
    /// Read one ticket by value.
    fn find<'a>(&'a self, ticket: &'a str) -> BoxFuture<'a, Option<TicketSnapshot>>;

    /// Claim a ticket: set `used_at` **only** while it is still null. `true` when this
    /// caller won, `false` when somebody else already did.
    fn claim<'a>(&'a self, id: &'a str, now_ms: i64) -> BoxFuture<'a, bool>;

    /// Write a fresh ticket.
    ///
    /// Answers `false` when it could not be written, and the caller must then refuse the
    /// sign-in: a redirect carrrying a ticket nobody can redeem looks like a successful
    /// login that immediately fails, which is worse than a message saying so.
    fn save<'a>(&'a self, ticket: &'a LoginTicket) -> BoxFuture<'a, bool>;
}

/// A fresh ticket for `user_id`.
#[must_use]
pub fn new_ticket(user_id: &str, now_ms: i64) -> LoginTicket {
    let mut bytes = [0u8; TICKET_BYTES];
    rand::thread_rng().fill_bytes(&mut bytes);
    LoginTicket {
        ticket: base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(bytes),
        user_id: user_id.to_owned(),
        expires_at_ms: now_ms + TICKET_TTL_MS,
    }
}

/// Issue a ticket for `user_id`: build it, write it, and answer it.
///
/// The write is checked. A callback that could not store its ticket has to say so,
/// because the browser would otherwise follow a link whose ticket is not in the table.
pub async fn issue_login_ticket(
    store: &dyn TicketStore,
    user_id: &str,
    now_ms: i64,
) -> Option<LoginTicket> {
    let ticket = new_ticket(user_id, now_ms);
    if store.save(&ticket).await {
        Some(ticket)
    } else {
        None
    }
}

/// Redeem a ticket, exactly once, returning the user it belongs to.
pub async fn redeem_login_ticket(
    store: &dyn TicketStore,
    ticket: &str,
    now_ms: i64,
) -> Option<String> {
    let row = store.find(ticket).await?;
    if !row.is_redeemable(now_ms) {
        return None;
    }
    // The claim is what makes it single-use: a read followed by a write would let two
    // simultaneous exchanges both succeed.
    if !store.claim(&row.id, now_ms).await {
        return None;
    }
    Some(row.user_id)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::test_support::block_on;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::sync::Mutex;

    #[derive(Default)]
    struct FakeStore {
        rows: Mutex<Vec<TicketSnapshot>>,
        claims: AtomicUsize,
        /// Simulates a second reader that saw the row before it was claimed: `find`
        /// reports `used_at` as still null.
        stale_reads: bool,
        /// Simulates a write the table refused.
        unwritable: bool,
    }

    impl TicketStore for FakeStore {
        fn find<'a>(&'a self, ticket: &'a str) -> BoxFuture<'a, Option<TicketSnapshot>> {
            Box::pin(async move {
                self.rows
                    .lock()
                    .expect("mutex")
                    .iter()
                    .find(|row| row.ticket == ticket)
                    .cloned()
                    .map(|mut row| {
                        if self.stale_reads {
                            row.used_at_ms = None;
                        }
                        row
                    })
            })
        }

        fn claim<'a>(&'a self, id: &'a str, now_ms: i64) -> BoxFuture<'a, bool> {
            Box::pin(async move {
                self.claims.fetch_add(1, Ordering::SeqCst);
                let mut rows = self.rows.lock().expect("mutex");
                let Some(row) = rows.iter_mut().find(|row| row.id == id) else {
                    return false;
                };
                // One conditional update: only wins while `used_at` is still NULL.
                if row.used_at_ms.is_some() {
                    return false;
                }
                row.used_at_ms = Some(now_ms);
                true
            })
        }

        fn save<'a>(&'a self, ticket: &'a LoginTicket) -> BoxFuture<'a, bool> {
            Box::pin(async move {
                if self.unwritable {
                    return false;
                }
                self.rows.lock().expect("mutex").push(TicketSnapshot {
                    // The ticket value is already 32 random bytes, so it doubles as the
                    // row id: unique per issue, which is all the claim needs.
                    id: ticket.ticket.clone(),
                    ticket: ticket.ticket.clone(),
                    user_id: ticket.user_id.clone(),
                    expires_at_ms: ticket.expires_at_ms,
                    used_at_ms: None,
                });
                true
            })
        }
    }

    const NOW_MS: i64 = 1_700_000_000_000;

    fn store_with(expires_at_ms: i64, used_at_ms: Option<i64>) -> FakeStore {
        let store = FakeStore::default();
        store.rows.lock().expect("mutex").push(TicketSnapshot {
            id: "t1".into(),
            ticket: "opaque".into(),
            user_id: "u1".into(),
            expires_at_ms,
            used_at_ms,
        });
        store
    }

    /// The invariant: a ticket is redeemed once. The second exchange is refused even
    /// though the row (and the token it would have produced) is still there.
    #[test]
    fn a_login_ticket_is_redeemed_exactly_once() {
        let store = store_with(NOW_MS + TICKET_TTL_MS, None);
        assert_eq!(
            block_on(redeem_login_ticket(&store, "opaque", NOW_MS)).as_deref(),
            Some("u1")
        );
        assert_eq!(block_on(redeem_login_ticket(&store, "opaque", NOW_MS)), None);
        // The second attempt is refused by the row's own state, so it costs no write.
        assert_eq!(store.claims.load(Ordering::SeqCst), 1);
    }

    /// The conditional claim is what makes it single-use under a race: a reader that
    /// still sees `used_at` as null loses the claim and gets nothing.
    #[test]
    fn a_lost_claim_race_is_refused() {
        let store = FakeStore {
            stale_reads: true,
            ..store_with(NOW_MS + TICKET_TTL_MS, None)
        };
        assert_eq!(
            block_on(redeem_login_ticket(&store, "opaque", NOW_MS)).as_deref(),
            Some("u1")
        );
        assert_eq!(block_on(redeem_login_ticket(&store, "opaque", NOW_MS)), None);
        assert_eq!(
            store.claims.load(Ordering::SeqCst),
            2,
            "the second attempt read a stale row and lost the conditional update"
        );
    }

    /// An expired or already-used ticket is refused, and no claim is attempted for it —
    /// the row is not worth a write.
    #[test]
    fn an_expired_ticket_is_refused_without_a_claim() {
        let expired = store_with(NOW_MS - 1, None);
        assert_eq!(block_on(redeem_login_ticket(&expired, "opaque", NOW_MS)), None);
        assert_eq!(expired.claims.load(Ordering::SeqCst), 0);

        let used = store_with(NOW_MS + 60_000, Some(NOW_MS - 5));
        assert_eq!(block_on(redeem_login_ticket(&used, "opaque", NOW_MS)), None);
        assert_eq!(used.claims.load(Ordering::SeqCst), 0);

        let missing = FakeStore::default();
        assert_eq!(block_on(redeem_login_ticket(&missing, "nope", NOW_MS)), None);
    }

    /// A fresh ticket is unpredictable, belongs to its user and lives for a minute.
    #[test]
    fn a_fresh_ticket_is_opaque_and_short_lived() {
        let first = new_ticket("u1", NOW_MS);
        let second = new_ticket("u1", NOW_MS);
        assert_ne!(first.ticket, second.ticket);
        assert_eq!(first.ticket.len(), 43);
        assert_eq!(first.expires_at_ms, NOW_MS + TICKET_TTL_MS);
        assert_eq!(TICKET_TTL_MS, 60_000);
        assert!(TicketSnapshot {
            id: "t".into(),
            ticket: first.ticket,
            user_id: "u1".into(),
            expires_at_ms: first.expires_at_ms,
            used_at_ms: None,
        }
        .is_redeemable(NOW_MS));
    }

    /// Issuing a ticket has to prove it was written: the redirect that follows carries it,
    /// so a silent write failure would hand the browser a link that can never be redeemed
    /// and present the whole sign-in as a success that instantly failed.
    #[test]
    fn an_issued_ticket_is_written_and_a_refused_write_issues_nothing() {
        let store = FakeStore::default();
        let issued = block_on(issue_login_ticket(&store, "u1", NOW_MS)).expect("written");
        assert_eq!(issued.user_id, "u1");
        assert_eq!(store.rows.lock().expect("mutex").len(), 1);
        assert_eq!(block_on(redeem_login_ticket(&store, &issued.ticket, NOW_MS)).as_deref(), Some("u1"));

        let refusing = FakeStore { unwritable: true, ..FakeStore::default() };
        assert_eq!(block_on(issue_login_ticket(&refusing, "u1", NOW_MS)), None);
    }
}
