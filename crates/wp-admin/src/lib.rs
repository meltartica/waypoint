//! What an **operator** looks at: the model catalogue, money, quota, budgets,
//! analytics, the request log and the instance-settings registry.
//!
//! Split from `wp-features` (what a *model* can do) because twelve services in
//! one crate could not be ported honestly inside the 300-line budget. Ported from
//! `apps/api/src/services/{instance-settings,model-catalog,pricing,
//! prices-scheduler,quota,account-health,analytics,budgets,request-log,
//! model-aliases,billing}.ts`.
//!
//! ## What this crate is, and what it is not
//!
//! Every module here answers a question about **state an operator owns**, and
//! every module is a pure function over rows, plus one injected dependency for
//! anything that would otherwise need a database, a socket or a wall clock. That
//! is not decoration: the invariants below are all time- or money-dependent
//! (calendar months, cache TTLs, bench windows, a price snapshot's age), and a
//! test that waits ten seconds is a test nobody runs.
//!
//! So:
//!
//! - **Rows are parameters.** [`settings::Snapshot::load`] takes
//!   [`wp_db::models::system_setting::SystemSettingRow`]s, the catalogue takes a
//!   [`catalog::AccountModelList`] projection, the request log builds a
//!   [`wp_db::queries::request_log::NewRequest`].
//! - **The clock is a trait** ([`Clock`]). `budgets` reads a **calendar** month
//!   from it, `health` expires benches against it, `pricing` measures a
//!   snapshot's age with it, and the spend cache measures its TTL with it.
//! - **The environment is a trait** ([`settings::Env`]) so the four env-seeded
//!   defaults are testable without touching the process environment.
//! - **The network is a trait** ([`pricing::sync::CatalogSource`],
//!   [`quota::provider::QuotaReader`]) so "interval 0 makes no outbound call" is
//!   an assertion rather than a promise.
//!
//! ## The invariants this crate owns
//!
//! Each is a named test in its module, and each one was a real bug in the
//! TypeScript:
//!
//! 1. settings bounds are in the **validated** unit (milliseconds for a
//!    duration), so every declared default passes its own validation;
//! 2. bounds **reject**, they never clamp;
//! 3. `gateway.maxInflight` of `0` or garbage means **256**, not uncapped;
//! 4. `build_model_catalog()` never filters a provider sync (circular);
//! 5. a disabled model stays in the provider's model list;
//! 6. a free model (`0`/`0`) still gets a price row;
//! 7. `billing_provider` is **many-to-one** and is a function, not a map;
//! 8. a budget limit of `0` is rejected, a malformed one means no budget;
//! 9. `block` is 429 with **no** `Retry-After`, `warn` is a header;
//! 10. cap-message decimals come from the **smaller** amount;
//! 11. spend is cached for a stated 10s and a month is the calendar month;
//! 12. health benches deterministic failures only, never the last account;
//! 13. `record_request` is the single writer (cache hit = zeros, abort = 499);
//! 14. aliases: no chain, no shadow, and never in the catalogue;
//! 15. `prices.syncIntervalHours = 0` disables the refresh *and its calls*.
//!
//! ## Where the TypeScript was not portable
//!
//! Nothing in this crate's share of the migration needed a guess: every algorithm's intent
//! is stated in the TypeScript's own comments, and [`Error::NotPortable`] stays as the
//! escape hatch for the next port that is not so lucky. What was left out is owned by
//! another crate rather than unknown — the request log's replay body (only the code holding
//! the `ChatRequest` knows which fields describe the request, so it lives in `wp-features`)
//! and the catalogue's Redis invalidation (a cache is a mutable global, and a builder that
//! owns one cannot be asserted on).

#![deny(missing_docs)]
#![forbid(unsafe_code)]

pub mod analytics;
pub mod budgets;
pub mod catalog;
pub mod health;
pub mod pricing;
pub mod quota;
pub mod reqlog;
pub mod settings;

use chrono::NaiveDateTime;

/// Crate name, so the wiring crate can assert it linked the intended artifact.
pub const CRATE: &str = "wp-admin";

/// Everything this crate can fail with.
///
/// Deliberately small. This crate decides policy over rows it was handed, so a
/// failure is either a **rejected value** (four variants) or a dependency that
/// could not answer ([`Error::Unavailable`]). There is no `Database` variant: the
/// database belongs to `wp-db`, and a module here that fetched its own rows could
/// not be tested offline.
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub enum Error {
    /// A TypeScript algorithm whose intent could not be recovered from the source.
    ///
    /// The port keeps the shape and refuses the guess. `why` names the owning
    /// concern, so the follow-up is a question about one function rather than a
    /// hunt through a module.
    #[error("not portable: {why}")]
    NotPortable {
        /// Which concern the missing decision belongs to.
        why: &'static str,
    },

    /// A value failed a declared rule. Names the field and the rule, never the
    /// value, because this message reaches a response body and an access log.
    #[error("invalid {field}: {rule}")]
    Validation {
        /// The field that failed, e.g. `"gateway.maxBodyMb"`.
        field: &'static str,
        /// The rule it failed, phrased for a person.
        rule: String,
    },

    /// A spend cap with two plausible readings, e.g. a limit of `0`.
    #[error("budget rejected: {why}")]
    InvalidBudget {
        /// Why the cap cannot be stored.
        why: &'static str,
    },

    /// One or more settings in a patch were rejected, and **nothing** was written.
    ///
    /// All-or-nothing: a partially applied settings form is harder to reason
    /// about than a rejected one, so this variant carries every fault and the
    /// caller's store is untouched.
    #[error("{} setting(s) rejected", .0.len())]
    SettingsRejected(Vec<SettingFault>),

    /// A dependency could not answer: a price snapshot, a quota surface, a spend
    /// sum.
    #[error("{what}")]
    Unavailable {
        /// Value-free description of what did not answer.
        what: String,
    },
}

impl Error {
    /// The stable machine code a client branches on.
    ///
    /// `INVALID_BUDGET` is the one `AGENTS.md` §9 names, so it is spelled exactly
    /// as the TypeScript did.
    pub const fn code(&self) -> &'static str {
        match self {
            Self::NotPortable { .. } => "NOT_PORTABLE",
            Self::Validation { .. } => "VALIDATION_ERROR",
            Self::InvalidBudget { .. } => "INVALID_BUDGET",
            Self::SettingsRejected(_) => "INVALID_SETTING",
            Self::Unavailable { .. } => "UPSTREAM_UNAVAILABLE",
        }
    }

    /// The HTTP status the dashboard should answer with.
    pub const fn status(&self) -> u16 {
        match self {
            Self::Unavailable { .. } => 502,
            Self::NotPortable { .. }
            | Self::Validation { .. }
            | Self::InvalidBudget { .. }
            | Self::SettingsRejected(_) => 400,
        }
    }
}

/// One rejected setting from an all-or-nothing patch.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SettingFault {
    /// The key the operator wrote.
    pub key: String,
    /// Why it was refused, phrased for a person.
    pub message: String,
}

impl SettingFault {
    /// Pair a key with a message.
    pub fn new(key: impl Into<String>, message: impl Into<String>) -> Self {
        Self {
            key: key.into(),
            message: message.into(),
        }
    }
}

/// The wall clock, injected.
///
/// One method, returning **server-local naive** time, because that is the frame
/// the money decisions use: a `month` budget resets on the first of the calendar
/// month as the server reckons it, and `billing`'s `YYYY-MM` window is the same
/// frame. A UTC instant would make the reset depend on the offset of whoever
/// asks, which is how two replicas disagree about which day a dollar belongs to.
pub trait Clock {
    /// Now, on the server's own wall clock.
    fn now(&self) -> NaiveDateTime;
}

/// A clock pinned to one instant.
///
/// For tests and for replaying a period window, so a calendar-month or TTL
/// assertion is deterministic instead of "usually".
#[derive(Debug, Clone, Copy)]
pub struct FixedClock(pub NaiveDateTime);

impl Clock for FixedClock {
    fn now(&self) -> NaiveDateTime {
        self.0
    }
}

pub use budgets::{Budget, BudgetAction, BudgetPeriod, BudgetScope, BudgetStatus};
pub use catalog::{CatalogEntry, ModelCatalog};
pub use health::{bench_reason, BenchReason, BenchTable, Identified};
pub use pricing::{billing_provider, billing_providers, PriceRow, PriceSource};
pub use settings::{SettingDefinition, SettingKind, SettingValue, Snapshot};
