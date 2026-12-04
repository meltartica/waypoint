//! `oidc_states` and `login_tickets`: the two short-lived rows an SSO login needs.
//!
//! Both exist because the authorization request and its callback can land on
//! **different replicas** behind a load balancer. An in-memory map would make SSO
//! fail intermittently, which is the worst kind of outage to diagnose.
//!
//! `code_verifier` (PKCE) and `nonce` live here because neither may round-trip
//! through the browser: the verifier would stop being proof of possession, and the
//! nonce would stop stopping a replay. `state` doubles as the CSRF token.
//!
//! The ticket exists for the same reason at a different step: the callback runs on
//! the server, so it cannot hand a dashboard session to the browser without putting
//! something in a URL. Tokens in a query string end up in history, logs and
//! referrers, so the URL carries an opaque ticket that is exchanged over XHR for the
//! real tokens — **once**, within a minute.

use chrono::NaiveDateTime;
use sqlx::FromRow;

/// One row of `oidc_states`.
#[derive(Debug, Clone, FromRow)]
pub struct OidcStateRow {
    /// Row id.
    pub id: String,
    /// The CSRF token, echoed back by the provider. Unique.
    pub state: String,
    /// PKCE verifier, presented at the token endpoint. Never sent to the browser.
    pub code_verifier: String,
    /// Ties the `id_token` back to this authorization request.
    pub nonce: String,
    /// Where to send the browser afterwards. Validated to be a local path.
    pub redirect_to: Option<String>,
    /// Creation time, UTC.
    pub created_at: NaiveDateTime,
    /// When the row stops being acceptable.
    pub expires_at: NaiveDateTime,
}

impl OidcStateRow {
    /// True when this request may still be completed.
    #[must_use]
    pub fn is_live(&self, now: NaiveDateTime) -> bool {
        self.expires_at > now
    }

    /// The post-login destination, when it is safe to use.
    ///
    /// Only a local path: `/...` and **not** `//...`, which a browser reads as a
    /// protocol-relative URL and follows off-site. The check lives here so a
    /// redirect cannot be added without it, and an unsafe value degrades to the
    /// default instead of failing the login.
    #[must_use]
    pub fn safe_redirect(&self) -> &str {
        match self.redirect_to.as_deref() {
            Some(path) if path.starts_with('/') && !path.starts_with("//") => path,
            _ => "/console",
        }
    }
}

/// One row of `login_tickets`.
#[derive(Debug, Clone, FromRow)]
pub struct LoginTicketRow {
    /// Row id.
    pub id: String,
    /// The opaque ticket. Unique.
    pub ticket: String,
    /// The user the login resolved to.
    pub user_id: String,
    /// Creation time, UTC.
    pub created_at: NaiveDateTime,
    /// When the ticket stops being redeemable.
    pub expires_at: NaiveDateTime,
    /// Non-null once redeemed. A claimed ticket is claimed by a conditional update
    /// on this column, so two simultaneous exchanges cannot both win.
    pub used_at: Option<NaiveDateTime>,
}

impl LoginTicketRow {
    /// True when this ticket may still be redeemed.
    #[must_use]
    pub fn is_redeemable(&self, now: NaiveDateTime) -> bool {
        self.used_at.is_none() && self.expires_at > now
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn state(redirect_to: Option<&str>) -> OidcStateRow {
        OidcStateRow {
            id: "o1".into(),
            state: "abc".into(),
            code_verifier: "verifier".into(),
            nonce: "nonce".into(),
            redirect_to: redirect_to.map(Into::into),
            created_at: crate::test_support::epoch(),
            expires_at: crate::test_support::epoch() + chrono::Duration::seconds(600),
        }
    }

    /// A protocol-relative path leaves the site, so it must not be followed.
    #[test]
    fn only_a_local_path_is_a_safe_redirect() {
        assert_eq!(state(Some("/console/keys")).safe_redirect(), "/console/keys");
        assert_eq!(state(Some("//evil.test")).safe_redirect(), "/console");
        assert_eq!(state(Some("https://evil.test")).safe_redirect(), "/console");
        assert_eq!(state(None).safe_redirect(), "/console");
    }

    /// An expired state row cannot complete a login.
    #[test]
    fn an_expired_state_is_not_live() {
        let row = state(None);
        assert!(row.is_live(crate::test_support::epoch()));
        assert!(!row.is_live(crate::test_support::epoch() + chrono::Duration::seconds(600)));
    }

    /// A ticket is single-use and short-lived: redeeming it twice must fail.
    #[test]
    fn a_redeemed_ticket_is_not_redeemable_again() {
        let now = crate::test_support::epoch();
        let mut ticket = LoginTicketRow {
            id: "t1".into(),
            ticket: "opaque".into(),
            user_id: "u1".into(),
            created_at: now,
            expires_at: now + chrono::Duration::seconds(60),
            used_at: None,
        };
        assert!(ticket.is_redeemable(now));
        ticket.used_at = Some(now);
        assert!(!ticket.is_redeemable(now));
        ticket.used_at = None;
        assert!(!ticket.is_redeemable(now + chrono::Duration::seconds(61)));
    }
}
