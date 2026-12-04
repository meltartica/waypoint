//! Provider specs, adapters and the router.
//!
//! Ported from `packages/adapters/src` (TS). Three things live here and nowhere
//! else:
//!
//! - **The spec registry.** [`ProviderSpec`] declares everything the rest of the
//!   gateway needs to know about a provider: label, models.dev id, credential
//!   kind, default endpoint, endpoint presets, catalogue URL, discovery shape,
//!   quota source and capabilities. [`registry`] is the ONE registration point,
//!   so adding a provider is one module plus one line. In TS the same facts were
//!   spread over twelve places in three packages and every one of them was a
//!   thing to forget.
//! - **The adapters.** Each speaks one upstream wire format and normalizes onto
//!   [`wp_types::StreamEvent`] / [`wp_types::ChatResponse`]. Seven of the twelve
//!   are the same OpenAI `/chat/completions` shape with different knobs, which is
//!   why [`providers::openai_like`] exists: seven near-identical adapters meant a
//!   fix to the reasoning delta had to be applied seven times.
//! - **The router.** [`Router`] orders the account pool and fails over. Its
//!   invariants are the expensive ones, and each has a test named after it:
//!   capable filtering is rotation-invariant, a stream is never retried after the
//!   caller has seen a chunk, an abort is a cancellation rather than a provider
//!   failure, `auto_resolve` is expressed as priority levels, `priority` is
//!   opt-in, and a provider-named task never contacts anyone else.
//!
//! ## Two seams, so nothing here needs a network
//!
//! [`Transport`] is the only place bytes reach the outside world, and
//! [`oauth::OAuthClient`] is the only place a credential is exchanged. Both are
//! traits with a `reqwest`/HTTP implementation for production and a recording
//! fake in the tests. `bun test` never needed a credential, and neither does
//! `cargo test` here: every request shape and every routing invariant is asserted
//! against a fake transport.
//!
//! ## Deliberate departures from the TS source
//!
//! - `Account.endpoint` is honoured by *every* adapter. In TS the Anthropic and
//!   Google adapters silently ignored it, which is the "editable, read by
//!   nothing" shape AGENTS.md keeps calling out.
//! - Cancellation is a [`tokio_util::sync::CancellationToken`] threaded through
//!   [`AdapterContext`] rather than a DOM `AbortSignal`, and
//!   [`AdapterError::Aborted`] is a variant, so "the caller hung up" cannot be
//!   mistaken for a provider failure by pattern-matching code.
//! - Capabilities are declared twice on purpose. [`ProviderCapabilities`] carries
//!   the TS-declared values verbatim (they are what `/providers` publishes), and
//!   [`capabilities::effective`] is what the adapter actually sends. The two
//!   disagree for Anthropic and Google, whose TS adapters flatten images to text
//!   while their specs claim vision.

#![deny(missing_docs)]
#![forbid(unsafe_code)]

pub mod adapter;
pub mod capabilities;
pub mod catalogue;
pub mod discovery;
pub mod headers;
pub mod http;
pub mod oauth;
pub mod providers;
pub mod registry;
pub mod router;
pub mod session;
pub mod spec;
pub mod token;

pub use adapter::{Adapter, AdapterContext, AdapterError};
pub use capabilities::{effective as effective_capabilities, EffectiveCapabilities};
pub use headers::ToolShape;
pub use http::{
    Body, BoxFuture, ByteStream, Clock, HttpRequest, HttpResponse, Method, ReqwestTransport,
    SystemClock, Transport, TransportError,
};
pub use registry::{build_registry, Env, EndpointOverrides, ProviderEntry, Registry};
pub use router::{
    capable_accounts, classify_failure, order_accounts, plan_with_native, Cursors, NullObserver,
    RouteError, RouteObserver, RouteOutcome, RouteRequest, RouteStream, Router, RoutingAccount,
    RoutingPlan, RetryPolicy,
};
pub use spec::{
    catalogue_ids, CredentialKind, DiscoveryKind, ProviderCapabilities, ProviderCatalogEntry,
    ProviderEndpoint, ProviderSpec, QuotaSource,
};
pub use catalogue::{is_disabled, parse_catalogue, ListedModel};
pub use token::TokenCounter;

/// The provider id type, re-exported because every public item here is keyed on it.
pub use wp_types::ProviderName;

/// Crate name, so the wiring crate can assert it linked the intended artifact.
pub const CRATE: &str = "wp-adapters";
