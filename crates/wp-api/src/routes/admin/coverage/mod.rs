//! The tests that hold this subtree together: every declared route refuses a caller without
//! its permission, and a literal route is never read as an `{id}`.
//!
//! Both are driven from [`super::ROUTES`] — the same table [`super::mount`] is documented
//! against — so a route that is served but undeclared fails
//! `the_route_table_covers_every_documented_dashboard_prefix`, and a route that is declared
//! but not served fails here. The pair is what makes the table trustworthy.
//!
//! ## Three files
//!
//! - [`harness`] builds a router with a synthetic grant list and fires one request at it.
//!   Nothing else in this tree knows how a token is minted.
//! - [`gates`] sweeps the table: every gated row refuses without its permission, an empty
//!   grant list refuses everything, and the personal surfaces stay open.
//! - [`literals`] proves dispatch: `/mcp/check-all`, `/conversations/search`, `/users/roles`
//!   and the three settings prefixes each answer something only their own handler can produce.
//!
//! The split is by the question a failure would answer — "is this route gated?" or "did this
//! route dispatch?" — because a failing file should name which of the two broke.

mod gates;
mod harness;
mod literals;
