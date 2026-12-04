//! The environment, injected.
//!
//! `wp_admin` declares four settings whose default is seeded from a variable
//! (`ACCOUNT_QUARANTINE_MS`, `GATEWAY_MAX_INFLIGHT`, `GATEWAY_MAX_BODY_MB`,
//! `PRICES_SYNC_INTERVAL_HOURS`) and takes an [`Env`] rather than reading
//! `std::env` — because reading it directly makes the default untestable and makes a
//! test's result depend on the machine it runs on.
//!
//! This file is the production implementation. It is four lines, and it is the **only**
//! place in the crate that reads the process environment apart from
//! [`crate::startup::Config::from_env`] — which is what lets every other module be
//! driven by a test with no ambient state.

use std::collections::BTreeMap;
use wp_admin::settings::Env;

/// The process environment.
#[derive(Debug, Clone, Copy, Default)]
pub struct ProcessEnv;

impl Env for ProcessEnv {
    fn var(&self, name: &str) -> Option<String> {
        std::env::var(name).ok()
    }
}

/// An environment built from a map, so a boot can be replayed from a config file.
///
/// Not used by [`ProcessEnv`]; it exists so `startup` can hand the snapshot a fixed
/// environment in a test without mutating the process's own (which is global and
/// makes tests race).
#[derive(Debug, Clone, Default)]
pub struct StaticEnv(pub BTreeMap<String, String>);

impl Env for StaticEnv {
    fn var(&self, name: &str) -> Option<String> {
        self.0.get(name).cloned()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A `StaticEnv` is empty by default, so a test that wants the compiled defaults
    /// says so instead of inheriting whatever the developer exported.
    #[test]
    fn a_static_environment_is_empty_until_it_is_given_a_value() {
        let empty = StaticEnv::default();
        assert_eq!(empty.var("GATEWAY_MAX_INFLIGHT"), None);
        let mut filled = StaticEnv::default();
        filled.0.insert("GATEWAY_MAX_INFLIGHT".to_owned(), "12".to_owned());
        assert_eq!(filled.var("GATEWAY_MAX_INFLIGHT").as_deref(), Some("12"));
    }
}
