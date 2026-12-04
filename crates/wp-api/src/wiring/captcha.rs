//! The Cap client, and the disabled case.
//!
//! Ported from `apps/api/src/services/captcha.ts`, whose client already lives in
//! [`wp_auth::CapClient`]. What this file owes is the **resolution**: whether this
//! instance has a captcha at all, and what to hand the login path when it does not.
//!
//! ## Half configured is a no-op, not a locked door
//!
//! `CAP_SITE_KEY` **and** `CAP_SECRET_KEY`, both set, are the whole switch
//! ([`CaptchaConfig::from_lookup`]). Half configured means no captcha, so an operator
//! who set a site key and forgot the secret still has a working login page instead of
//! a permanent 400. That is why [`client`] returns a pair: the config decides whether
//! the gate runs at all, and the verifier is only reachable when it does.
//!
//! ## The keys stay in the environment
//!
//! Not in `system_settings`. That registry is readable and writable from the
//! dashboard, and the secret is a credential.
//!
//! ## Why a disabled instance still has a verifier
//!
//! [`CaptchaGate`] short-circuits on `config.is_none()` before touching the verifier,
//! so the object is never asked. Keeping one in the state means the field is
//! non-optional, which removes an `Option<Option<...>>` from every call site — and
//! the fail-closed answer ([`CaptchaOutcome::Unavailable`]) is what it would say if it
//! ever were asked.

use std::sync::Arc;

use wp_auth::captcha::{self, CaptchaConfig, CaptchaOutcome, CaptchaVerifier};
use wp_auth::BoxFuture;

/// The Cap configuration, or `None` when this instance has no captcha.
pub fn config_from_env() -> Option<CaptchaConfig> {
    CaptchaConfig::from_lookup(|name| std::env::var(name).ok())
}

/// The pair the state holds: the switch and the verifier.
pub fn from_env() -> (Option<CaptchaConfig>, Arc<dyn CaptchaVerifier>) {
    match config_from_env() {
        Some(config) => (Some(config.clone()), Arc::new(captcha::CapClient::new(config))),
        None => (None, Arc::new(DisabledCaptcha)),
    }
}

/// The verifier an instance without a captcha holds.
///
/// Never reached — [`captcha::gate`] returns before consulting it — and it answers
/// [`CaptchaOutcome::Unavailable`] rather than `Ok` so that reaching it by accident
/// fails closed instead of waving a request through.
#[derive(Debug, Clone, Copy, Default)]
pub struct DisabledCaptcha;

impl CaptchaVerifier for DisabledCaptcha {
    fn verify<'a>(&'a self, _token: &'a str) -> BoxFuture<'a, CaptchaOutcome> {
        Box::pin(async { CaptchaOutcome::Unavailable })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::BTreeMap;

    fn pair(pairs: &[(&str, &str)]) -> Option<CaptchaConfig> {
        let map: BTreeMap<String, String> =
            pairs.iter().map(|(k, v)| ((*k).to_owned(), (*v).to_owned())).collect();
        CaptchaConfig::from_lookup(move |name| map.get(name).cloned())
    }

    /// The switch: both keys or nothing. Half configured is off, which is a working
    /// login page rather than a permanent rejection.
    #[test]
    fn the_captcha_is_on_only_when_both_keys_are_set() {
        assert!(pair(&[]).is_none());
        assert!(pair(&[("CAP_SITE_KEY", "site")]).is_none());
        assert!(pair(&[("CAP_SECRET_KEY", "sk-1")]).is_none());
        assert!(pair(&[("CAP_SITE_KEY", "site"), ("CAP_SECRET_KEY", "sk-1")]).is_some());
    }

    /// The disabled verifier fails closed. It cannot be reached through the gate, and
    /// this test is what keeps "cannot" true.
    #[tokio::test]
    async fn the_disabled_verifier_never_answers_ok() {
        let outcome = DisabledCaptcha.verify("anything").await;
        assert_eq!(outcome, CaptchaOutcome::Unavailable);
    }

    /// The widget endpoint is built from the key, because the key is part of the
    /// path (`/<siteKey>/challenge`) — restating it is how the login page asked Cap
    /// for `POST /challenge` and got a 404 that surfaced as "Internal server error".
    #[test]
    fn the_widget_endpoint_carries_the_site_key() {
        let config = pair(&[("CAP_SITE_KEY", "abc"), ("CAP_SECRET_KEY", "sk-1")]).expect("on");
        assert_eq!(config.widget_endpoint(), "/cap/abc/");
        assert!(config.siteverify_url().ends_with("/abc/siteverify"));
        assert!(!config.widget_endpoint().contains("sk-1"), "never the secret");
    }
}
