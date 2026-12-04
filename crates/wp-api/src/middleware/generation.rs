//! Which paths generate, and the per-key concurrency cap that may only count them.
//!
//! Two things that must agree, in one file so they cannot drift:
//!
//! 1. [`is_generation_path`] — the predicate `AGENTS.md` §9 calls the same one the
//!    global cap uses. It is the *only* answer to "does this request hold a slot",
//!    and it is derived from the path because the global cap is admitted before any
//!    body has been parsed.
//! 2. [`KeyConcurrency`] — `GatewayKey.maxSessions`, relabelled "Max Concurrent
//!    Requests". The column said "concurrent sticky sessions", which this gateway
//!    cannot have (it is stateless and holds no session), so it is enforced as the
//!    only thing it can mean here. `0` means unlimited and a malformed value means
//!    unlimited too: a bad number must not lock a key out of the gateway.
//!
//! ## Why the counter is drained by the admission service and not here
//!
//! A key's slot is claimed by `requireCaller`, which runs inside the router, and it
//! must be released when the **response stream** ends — which only the outermost
//! service sees. So the claim registers a decrement on the request's
//! [`ReleaseSet`](crate::middleware::release::ReleaseSet), and the admission service
//! drains that set at the real end. Applying the cap anywhere else would increment a
//! counter whose release never runs, and the key would be locked out permanently.
//!
//! The one deliberate fail-open: a request with **no** `ReleaseSet` in its
//! extensions did not go through the admission service, so its slot could never be
//! released. [`claim_key_slot`] answers [`KeyClaim::Uncounted`] rather than
//! incrementing a counter nothing drains. The alternative trades a permanent
//! lockout for an accounting win, which is the wrong way round.

use std::collections::HashMap;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};

use axum::extract::Request;
use wp_proto::Protocol;

use crate::middleware::release::ReleaseSet;

/// The protocol a generating path answers in, or `None` when it does not generate.
///
/// Everything absent is untouched by admission: listings, the dashboard, MCP tool
/// calls and health checks do not generate, so capping them would reject cheap
/// traffic to protect an expensive resource that is not in use.
pub fn generation_protocol(path: &str) -> Option<Protocol> {
    match path {
        "/v1/chat/completions" | "/v1/responses" => Some(Protocol::OpenAi),
        "/v1/messages" => Some(Protocol::Anthropic),
        // `/v1beta/models/<model>:generateContent` and `:streamGenerateContent`. The
        // listing (`/v1beta/models`) and `countTokens` are separate paths and cost
        // nothing, which is why the trailing slash is part of the prefix.
        p if is_gemini_generation(p) => Some(Protocol::Gemini),
        "/api/chat" | "/api/generate" => Some(Protocol::Ollama),
        _ => None,
    }
}

/// Whether a `/v1beta/models/...` path is a generation call.
///
/// The suffix is the discriminator, not the prefix: `:countTokens` and the listing are
/// on the same prefix and cost nothing, so counting them would let a key be throttled
/// while it merely counts tokens.
pub fn is_gemini_generation(path: &str) -> bool {
    path.starts_with("/v1beta/models/")
        && (path.ends_with(":generateContent") || path.ends_with(":streamGenerateContent"))
}

/// Does this path generate, and therefore claim a concurrency slot?
pub fn is_generation_path(path: &str) -> bool {
    generation_protocol(path).is_some()
}

/// What one attempt to claim a key's slot produced.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum KeyClaim {
    /// Not a generation path: this request does not count against the key at all.
    Free,
    /// A generation path, but the key has no cap and no claim was made.
    Unlimited,
    /// A generation path with no `ReleaseSet` on the request: nothing could drain the
    /// counter, so nothing is counted.
    Uncounted,
    /// Admitted, and the slot is registered for release.
    Admitted {
        /// How many of this key's requests are in flight, including this one.
        in_flight: u32,
        /// The cap that applied.
        limit: u32,
    },
    /// Refused: the key is at its own limit.
    Refused {
        /// How many are in flight.
        in_flight: u32,
        /// The cap that was hit.
        limit: u32,
    },
}

impl KeyClaim {
    /// Whether the request may continue.
    pub const fn is_allowed(self) -> bool {
        !matches!(self, Self::Refused { .. })
    }
}

/// The per-key counters: opaque bucket labels, never policy.
///
/// `Clone` is cheap and deliberate: a release closure needs a second handle on the
/// same map, and a closure cannot borrow one out of the state.
#[derive(Debug, Clone, Default)]
pub struct KeyConcurrency {
    in_flight: Arc<Mutex<HashMap<String, u32>>>,
    released: Arc<AtomicU64>,
}

impl KeyConcurrency {
    /// An empty set of counters.
    pub fn new() -> Self {
        Self::default()
    }

    /// A set whose releases are counted in the process snapshot.
    pub fn with_release_counter(released: Arc<AtomicU64>) -> Self {
        Self {
            in_flight: Arc::new(Mutex::new(HashMap::new())),
            released,
        }
    }

    /// How many of this key's requests are in flight.
    pub fn in_flight(&self, key_id: &str) -> u32 {
        self.lock().get(key_id).copied().unwrap_or(0)
    }

    /// How many keys currently hold a slot. Counters only, never ids.
    pub fn tracked_keys(&self) -> usize {
        self.lock().len()
    }

    /// Claim one slot for `key_id`, registering the release on `set`.
    ///
    /// The policy (how many) is a parameter, not a decision made here: this type
    /// owns "how much is in flight", never "who may do what".
    pub fn claim(&self, set: &Arc<ReleaseSet>, key_id: &str, limit: u32) -> KeyClaim {
        if limit == 0 {
            return KeyClaim::Unlimited;
        }
        let in_flight = {
            let mut counters = self.lock();
            let current = counters.get(key_id).copied().unwrap_or(0);
            if current >= limit {
                return KeyClaim::Refused { in_flight: current, limit };
            }
            counters.insert(key_id.to_owned(), current + 1);
            current + 1
        };
        let counters = self.in_flight.clone();
        let released = self.released.clone();
        let key = key_id.to_owned();
        set.register(move || {
            // A poisoned map still holds the counts; propagating the panic would fail
            // an unrelated request for someone else's bug.
            let mut guard = counters.lock().unwrap_or_else(|poison| poison.into_inner());
            let current = guard.get(&key).copied().unwrap_or(0);
            if current <= 1 {
                guard.remove(&key);
            } else {
                guard.insert(key, current - 1);
            }
            released.fetch_add(1, Ordering::SeqCst);
        });
        KeyClaim::Admitted { in_flight, limit }
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, HashMap<String, u32>> {
        self.in_flight
            .lock()
            .unwrap_or_else(|poison| poison.into_inner())
    }
}

/// Parse `GatewayKey.maxSessions`. `0`, a negative or nonsense means unlimited.
pub const fn parse_max_sessions(stored: i32) -> u32 {
    if stored < 1 {
        0
    } else {
        stored as u32
    }
}

/// Claim the slot for the key behind this request.
///
/// Reads the path from the request rather than taking it, so a caller cannot pass a
/// different one than the router matched, and takes the `ReleaseSet` from the
/// request's extensions — the admission service put it there before the router ran.
pub fn claim_key_slot(
    request: &Request,
    concurrency: &KeyConcurrency,
    key_id: &str,
    stored_max_sessions: i32,
) -> KeyClaim {
    if !is_generation_path(request.uri().path()) {
        return KeyClaim::Free;
    }
    let Some(set) = request.extensions().get::<Arc<ReleaseSet>>().cloned() else {
        return KeyClaim::Uncounted;
    };
    concurrency.claim(&set, key_id, parse_max_sessions(stored_max_sessions))
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::body::Body;
    use axum::extract::State;
    use axum::http::{Method, StatusCode};
    use axum::middleware::Next;
    use axum::response::{IntoResponse, Response};
    use axum::routing::post;
    use axum::Router;
    use tower::ServiceExt as _;

    /// Stands in for `requireCaller`: it claims the key's slot from inside the
    /// router, which is the only place the authenticated key is known.
    async fn claim_middleware(
        State(concurrency): State<KeyConcurrency>,
        request: Request,
        next: Next,
    ) -> Response {
        match claim_key_slot(&request, &concurrency, "key-1", 1) {
            KeyClaim::Refused { .. } => StatusCode::TOO_MANY_REQUESTS.into_response(),
            _ => next.run(request).await,
        }
    }

    /// Exactly the five generation surfaces and nothing else. A listing that starts
    /// with the same prefix (`/v1beta/models`) must not be counted: it costs nothing,
    /// and counting it would throttle a key while it only lists models.
    #[test]
    fn only_the_five_generation_surfaces_are_generation_paths() {
        for path in ["/v1/chat/completions", "/v1/responses", "/v1/messages", "/api/chat"] {
            assert!(is_generation_path(path), "{path} generates");
        }
        assert!(is_generation_path("/v1beta/models/gemini-2.0:generateContent"));
        assert!(!is_generation_path("/v1beta/models"), "the listing costs nothing");
        assert!(!is_generation_path("/v1beta/models/gemini-2.0:countTokens"));
        for path in ["/v1/models", "/healthz", "/accounts", "/mcp/thing"] {
            assert!(!is_generation_path(path), "{path} does not generate");
        }
    }

    /// `0` is unlimited and a negative is a malformed value that must not lock the
    /// key out, which is the documented reading of the column.
    #[test]
    fn a_zero_or_negative_max_sessions_is_unlimited() {
        assert_eq!(parse_max_sessions(0), 0);
        assert_eq!(parse_max_sessions(-4), 0);
        assert_eq!(parse_max_sessions(3), 3);
    }

    /// **The invariant.** Per-key concurrency counts only on generation paths, and
    /// it is drained by the admission service — the only code that sees the real end
    /// of a response. The response here is dropped unread, which is the streaming
    /// case: the handler returned long ago and the slot was still held.
    #[tokio::test]
    async fn per_key_concurrency_counts_only_generation_paths_and_is_drained_by_admission() {
        let state = crate::wiring::testing::state();
        let concurrency = state.infra.admission.keys().clone();

        let app = Router::new()
            .route("/v1/chat/completions", post(|| async { StatusCode::OK }))
            .route("/v1/models", post(|| async { StatusCode::OK }))
            .layer(axum::middleware::from_fn_with_state(
                concurrency.clone(),
                claim_middleware,
            ))
            // Outermost: it creates the `ReleaseSet` the claim registers on, and it
            // is the only place that sees the body end.
            .layer(state.infra.admission.layer());

        let post_to = |path: &'static str| {
            Request::builder()
                .method(Method::POST)
                .uri(path)
                .body(Body::empty())
                .expect("a valid request")
        };

        // A non-generation path never counts, so it is never throttled.
        let listing = app.clone().oneshot(post_to("/v1/models")).await.expect("response");
        assert_eq!(listing.status(), StatusCode::OK);
        assert_eq!(concurrency.tracked_keys(), 0, "a listing holds no per-key slot");
        drop(listing);

        // The first generation is admitted and its slot is HELD: the handler has
        // already returned, but the body has not ended.
        let first = app.clone().oneshot(post_to("/v1/chat/completions")).await.expect("response");
        assert_eq!(first.status(), StatusCode::OK);
        assert_eq!(concurrency.in_flight("key-1"), 1);

        // The second is refused while the first is still open.
        let second = app.clone().oneshot(post_to("/v1/chat/completions")).await.expect("response");
        assert_eq!(second.status(), StatusCode::TOO_MANY_REQUESTS);
        assert_eq!(concurrency.in_flight("key-1"), 1, "a refusal takes no slot");

        // Ending the first response is what drains it. Dropping it is the client
        // hanging up, which is one of the three real ends.
        drop(first);
        assert_eq!(concurrency.in_flight("key-1"), 0, "the slot was drained at the real end");
        assert_eq!(concurrency.tracked_keys(), 0);

        let third = app.oneshot(post_to("/v1/chat/completions")).await.expect("response");
        assert_eq!(third.status(), StatusCode::OK, "the drained key may generate again");
    }
}
