//! The tower stack, in the order `AGENTS.md` §4 documents.
//!
//! ```text
//! request ─→ admission (outermost: over the response BODY)
//!          ─→ request id
//!          ─→ audit          ← registered ONCE, so a new router cannot be added without it
//!          ─→ cors
//!          ─→ trace
//!          ─→ body            ← a write with no body gets `{}`, not a 415
//!          ─→ router ─→ [dashboard JWT guard | protocol guard] ─→ handler
//! ```
//!
//! The order is not cosmetic:
//!
//! - **Admission is outermost**, because it replaces the response body and must see
//!   the real end of the stream ([`admission`]).
//! - **Audit is in front of every route**, not on the individual routers. In the TS
//!   this was the whole guarantee: "registering it per router is exactly how one
//!   forgets" ([`audit`]).
//! - **Request id before audit**, so a coarse entry and the access log share one id.
//! - **CORS and trace are inside**, because a 413 from admission must not carry the
//!   dashboard's permissive CORS headers: it is answered to a protocol client.

pub mod admission;
pub mod audit;
pub mod auth;
pub mod budget_warning;
pub mod cors;
pub mod generation;
pub mod json_body;
pub mod logging;
pub mod protocol_auth;
pub mod release;
pub mod request_id;
