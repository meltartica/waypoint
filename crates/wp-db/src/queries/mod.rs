//! The hot-path queries, one named function each.
//!
//! Small on purpose. This module is not a repository layer for the 30 models — a
//! generic CRUD surface for 30 tables is how a data-access crate turns into a
//! framework nobody can change. It holds the reads and writes that the request path
//! touches on **every call**, because those are the ones whose cost and correctness a
//! test must pin down:
//!
//! - [`gateway_key::resolve`] — one round trip per authenticated request.
//! - [`permissions::resolve`] — one round trip per request, never a JWT claim.
//! - [`request_log::record_request`] — the single writer of the usage row.
//!
//! Every statement is a `pub const` so a test can assert its shape (columns,
//! quoting, placeholder count) without a database. That is the only way a pattern
//! like "quote the camelCase column" stays true after this port: the compiler cannot
//! see inside a SQL string, so the assertions have to.
//!
//! ## What used to be declared here
//!
//! Three stubs returned `Error::NotPortable` for statements belonging to other crates —
//! session retention, usage aggregation and cache pruning. They are gone: each one was a
//! function no caller ever invoked, so the "named hole" they advertised was a hole nothing
//! could fall into. The statements live where their rules live (`wp-auth::session`,
//! `wp-api`'s analytics, `wp-features`' cache sweep), and a stub that errors when called
//! only teaches the next implementer to route around this crate.

pub mod gateway_key;
pub mod permissions;
pub mod request_log;
