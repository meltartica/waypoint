//! The `Adapter` trait: one upstream wire format, normalized.
//!
//! Ported from `ProviderAdapter` in `packages/types`. Four methods plus a
//! capability query, and every adapter is reachable as a trait object so the
//! registry can hold one of each without a `match` at the call site.
//!
//! ## Why the futures are boxed
//!
//! Object safety. `async fn` in a trait is not object-safe without a boxing
//! crate, and this workspace forbids adding one for a single dispatch point. The
//! cost is one allocation per call, against a request that is about to open a TLS
//! connection.
//!
//! ## Cancellation is a variant, not an exception
//!
//! TS distinguished a caller hanging up by sniffing `err.name === "AbortError"`
//! over three SDK spellings (`APIUserAbortError`, `DOMException`, undici's
//! `ABORT_ERR`) plus the signal as a tie-breaker. Here it is
//! [`AdapterError::Aborted`], so the router cannot accidentally retry or quarantine
//! on it: [`AdapterError::is_abort`] is the one predicate, and the cancellation
//! token in [`AdapterContext`] covers the case where the adapter never got as far
//! as an error.

use futures::Stream;
use std::pin::Pin;
use wp_types::{Account, ChatRequest, ChatResponse, ProviderName, StreamEvent};

use crate::http::BoxFuture;

/// A stream of normalized events, as an adapter produces them.
pub type EventStream<'a> = Pin<Box<dyn Stream<Item = Result<StreamEvent, AdapterError>> + Send + 'a>>;

/// Everything that can go wrong in an adapter.
///
/// Deliberately flat: the router only ever needs to answer three questions — is
/// this a cancellation, is it deterministic (so the account is dead), and what
/// status should the caller see.
#[derive(Debug, Clone, thiserror::Error)]
pub enum AdapterError {
    /// The caller hung up. Never a provider failure: no retry, no failover, no
    /// quarantine.
    #[error("request aborted by the caller")]
    Aborted,
    /// The account is missing the credential this provider needs.
    #[error("{provider} account has no usable credential: {detail}")]
    MissingCredential {
        /// Which provider.
        provider: ProviderName,
        /// What was missing.
        detail: String,
    },
    /// The transport failed before a response existed (DNS, TLS, reset).
    #[error("transport error talking to {provider}: {detail}")]
    Transport {
        /// Which provider.
        provider: ProviderName,
        /// The underlying message.
        detail: String,
    },
    /// The provider answered with a non-2xx status.
    #[error("{provider} answered {status}: {body}")]
    Upstream {
        /// Which provider.
        provider: ProviderName,
        /// The upstream status.
        status: u16,
        /// The first slice of the body, for the operator.
        body: String,
    },
    /// The response could not be read as the shape the adapter expects.
    #[error("{provider} sent an unreadable response: {detail}")]
    Decode {
        /// Which provider.
        provider: ProviderName,
        /// What was wrong.
        detail: String,
    },
}

impl AdapterError {
    /// True when this is a cancellation rather than a provider failure.
    pub fn is_abort(&self) -> bool {
        matches!(self, AdapterError::Aborted)
    }

    /// The upstream status, when there was one.
    pub fn status(&self) -> Option<u16> {
        match self {
            AdapterError::Upstream { status, .. } => Some(*status),
            _ => None,
        }
    }

    /// Which provider produced this.
    pub fn provider(&self) -> Option<ProviderName> {
        match self {
            AdapterError::Aborted => None,
            AdapterError::MissingCredential { provider, .. }
            | AdapterError::Transport { provider, .. }
            | AdapterError::Upstream { provider, .. }
            | AdapterError::Decode { provider, .. } => Some(*provider),
        }
    }

    /// A missing-credential error.
    pub fn missing(provider: ProviderName, detail: impl Into<String>) -> Self {
        AdapterError::MissingCredential {
            provider,
            detail: detail.into(),
        }
    }

    /// A decode error.
    pub fn decode(provider: ProviderName, detail: impl Into<String>) -> Self {
        AdapterError::Decode {
            provider,
            detail: detail.into(),
        }
    }

    /// A transport error.
    pub fn transport(provider: ProviderName, detail: impl Into<String>) -> Self {
        AdapterError::Transport {
            provider,
            detail: detail.into(),
        }
    }
}

/// Per-request state an adapter may not ignore.
///
/// `scope` is the owning user, used by OpenCode's stable conversation id so that
/// two callers who happen to open with the same sentence do not share a session.
#[derive(Debug, Clone, Default)]
pub struct AdapterContext {
    cancel: Option<tokio_util::sync::CancellationToken>,
    scope: String,
}

impl AdapterContext {
    /// A context with no cancellation and no scope.
    pub fn new() -> Self {
        Self::default()
    }

    /// A context scoped to `scope` (the caller's user id).
    pub fn scoped(scope: impl Into<String>) -> Self {
        Self {
            cancel: None,
            scope: scope.into(),
        }
    }

    /// Attach a cancellation token.
    pub fn with_cancel(mut self, token: tokio_util::sync::CancellationToken) -> Self {
        self.cancel = Some(token);
        self
    }

    /// The scope, empty when unset.
    pub fn scope(&self) -> &str {
        &self.scope
    }

    /// Whether the caller has hung up.
    pub fn is_cancelled(&self) -> bool {
        self.cancel
            .as_ref()
            .is_some_and(tokio_util::sync::CancellationToken::is_cancelled)
    }

    /// The token itself, so it can ride on an outbound request and stop it.
    pub fn cancel_token(&self) -> Option<tokio_util::sync::CancellationToken> {
        self.cancel.clone()
    }

    /// `Err(Aborted)` when the caller has hung up, so an adapter can stop before
    /// doing more work with a convenient `?`.
    pub fn check(&self) -> Result<(), AdapterError> {
        if self.is_cancelled() {
            Err(AdapterError::Aborted)
        } else {
            Ok(())
        }
    }
}

/// One provider's wire format.
pub trait Adapter: Send + Sync {
    /// Which provider this speaks for.
    fn name(&self) -> ProviderName;

    /// One buffered generation.
    fn chat<'a>(
        &'a self,
        request: &'a ChatRequest,
        account: &'a Account,
        context: &'a AdapterContext,
    ) -> BoxFuture<'a, Result<ChatResponse, AdapterError>>;

    /// One streamed generation.
    ///
    /// Errors are items, not a failed future: a stream that breaks halfway has to
    /// surface the failure to a caller that has already received text, and a
    /// rejected `Future` cannot do that.
    fn stream<'a>(
        &'a self,
        request: &'a ChatRequest,
        account: &'a Account,
        context: &'a AdapterContext,
    ) -> EventStream<'a>;

    /// Tokens in `text`, by [`crate::token`]'s documented approximation.
    fn count_tokens(&self, text: &str) -> usize;

    /// Whether this account can authenticate right now.
    ///
    /// Not "the key is non-empty": Copilot exchanges the token, because the GitHub
    /// token it stores is not the inference credential, and an account with no
    /// subscription must fail validation rather than look healthy and 401 later.
    fn validate_config<'a>(
        &'a self,
        account: &'a Account,
        context: &'a AdapterContext,
    ) -> BoxFuture<'a, Result<bool, AdapterError>>;

    /// Whether this adapter can stream at all.
    ///
    /// The router skips an adapter that cannot, which is what makes the buffered
    /// fallback reachable rather than a provider being retried pointlessly.
    fn supports_stream(&self) -> bool {
        true
    }
}
