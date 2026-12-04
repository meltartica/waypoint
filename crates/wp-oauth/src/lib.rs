//! The sign-in role: the Codex loopback callback server, and the state it captures into.
//!
//! ## Why this crate exists at all
//!
//! OpenAI's Codex client has exactly one registered redirect URI,
//! `http://localhost:1455/auth/callback`. The authorize endpoint accepts any `redirect_uri` and
//! then only completes at the registered one, so a gateway that wants a browser sign-in has to
//! own that port. `wp-api` is replicable and publishes no port; the TypeScript solves this with a
//! separate `oauth` compose service, and this crate is the same decision in Rust.
//!
//! ## What moved, and what did not
//!
//! The device flow, the PKCE pair, the Copilot token mint and the refresh grant all live in
//! `wp_adapters::oauth` — they are HTTP shapes, not listeners, and duplicating them here would
//! mean two spellings of the same GitHub request. What is left is genuinely local:
//!
//! | Module | Holds |
//! |---|---|
//! | [`pending`] | what a half-finished sign-in is, and the four verbs a store needs |
//! | [`pg`] | those verbs over `codex_sign_ins` |
//! | [`callback`] | the axum listener on the registered port |
//! | [`claims`] | the two `id_token` claims a Codex account cannot work without |
//!
//! ## One deliberate difference from the TypeScript
//!
//! The TypeScript keeps pending sign-ins in a module-level `Map` in the `oauth` service's
//! process. Here they are rows. The flow's security is unchanged — the `state` value is still
//! the grant — but a listener restart no longer loses a sign-in someone is halfway through, and
//! the replica that started a flow need not be the replica that receives the callback.

#![deny(missing_docs)]
#![forbid(unsafe_code)]

pub mod callback;
pub mod claims;
pub mod pending;
pub mod pg;

pub use callback::{redirect_uri, router, CallbackState, DEFAULT_PORT, PORT_ENV};
pub use claims::{claims_from_id_token, claims_of, IdTokenClaims, CHATGPT_AUTH_CLAIM};
pub use pending::{SignIn, SignInStatus, SignInStore, SIGN_IN_TTL_MS};
pub use pg::PgSignInStore;

/// Crate name, so the wiring crate can assert it linked the intended artifact.
pub const CRATE: &str = "wp-oauth";
