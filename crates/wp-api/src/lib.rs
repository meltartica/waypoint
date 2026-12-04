//! axum wiring, tower layers, controllers.
//!
//! This crate owns the process: the axum app, the tower layer stack, the startup
//! order, and **the concrete implementation of every trait the other nine crates
//! left as a seam**. Nothing here decides policy; it decides *which* implementation
//! answers and in *what order* the app is assembled.
//!
//! ## The module tree, and why each part is where it is
//!
//! | Module | What it is |
//! |---|---|
//! | [`state`] | `AppState`: the seam, grouped into five sub-structs so no file sprawls |
//! | [`wiring`] | one thin adapter per seam, over `wp-db` or `reqwest` |
//! | [`middleware`] | request id, logging, cors, audit, admission, auth, protocol auth |
//! | [`error`] | **the single place that decides a status code** |
//! | [`app`] | the router, the mount table and its order |
//! | [`startup`] | the load-bearing boot order (`AGENTS.md` §11 trap 17) |
//! | [`routes`] | a placeholder: the health route and the empty mount table |
//!
//! ## The invariants that only exist at this layer
//!
//! Each has one test, named after it:
//!
//! 1. The admission slot is held until the response **stream** ends, not until the
//!    handler returns ([`middleware::admission`]).
//! 2. Per-key concurrency counts only on generation paths, drained by the same code
//!    that sees the real end of a response ([`middleware::generation`]).
//! 3. A body-size cap from `Content-Length` alone is not a cap
//!    ([`middleware::admission`]).
//! 4. `requireCaller` enforces per-key policy **before** the role lookup, and
//!    resolves permissions exactly as the dashboard guard does
//!    ([`middleware::protocol_auth`]).
//! 5. Revocation is checked inside token verification, so protocol surfaces that
//!    accept a dashboard JWT inherit it ([`middleware::protocol_auth`]).
//! 6. Quarantine is applied **after** `capableAccounts` ([`wiring::routing`]).
//! 7. A literal segment beats a param regardless of registration order, and the
//!    mount table lists the specific prefix first ([`app`]).
//! 8. Instance settings are loaded **before** the workers start ([`startup`]).
//!
//! ## Two things this crate deliberately does not do
//!
//! It does not port the ~42 route handlers: `src/routes/` holds a health route and
//! the empty mount table, and the handler agent replaces it. And it does not read
//! the process environment anywhere except [`startup::Config::from_env`], so every
//! other module is drivable from a test with no ambient state.

#![deny(missing_docs)]
#![forbid(unsafe_code)]

pub mod app;
pub mod error;
/// The once-only timers: what `WAYPOINT_ROLE=worker` owns, plus the per-replica sweeps.
pub mod jobs;
pub mod middleware;
pub mod routes;
pub mod startup;
pub mod state;
pub mod wiring;

/// Crate name, so the wiring crate can assert it linked the intended artifact.
pub const CRATE: &str = "wp-api";
