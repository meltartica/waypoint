//! Admission control: the concurrency cap and the body-size cap, over the **body**.
//!
//! Ported from `apps/api/src/services/gateway-limits.ts`, and the port keeps the one
//! structural decision that file paid for: **the slot is held until the response
//! stream ends, not until the handler returns.** A streaming route returns as soon
//! as it has built its body, and the generation keeps running for as long as the
//! model thinks — so a cap released at handler return is a cap on handlers.
//!
//! ## Why this is a service and not middleware
//!
//! The TS could not express it as Hono middleware at all: returning a new `Response`
//! when `c.res` is set makes Hono re-wrap it, and in Bun the second wrapper lands on
//! a locked stream, so every request answered `Body already used`. It had to wrap
//! `app.fetch`, the outermost boundary.
//!
//! axum has no such re-wrap, but the same rule applies for a different reason: this
//! layer replaces the body, so it must be the **outermost** one. Applied inside a
//! nested router it would wrap a body that a further layer then wraps again, and the
//! counters would be released for a request whose stream no longer exists. [`app`]
//! applies it last, over the finished router.
//!
//! ## The three exit paths, each released exactly once
//!
//! Normal completion, a mid-flight body error, and a body that is **never polled**
//! (a 204, a HEAD, a client that vanished before the first read). [`Slot`] is
//! idempotent, so a path that reaches it twice (completion then drop) counts once. A
//! leaked slot is worse than a missed rejection: it shrinks the effective cap by one,
//! permanently, until the process restarts — which is why `released` is in the
//! `/healthz` snapshot.
//!
//! ## A `Content-Length` check alone is not a size cap
//!
//! `AGENTS.md` §9 states it, and the reason is a client, not a header: a chunked or
//! HTTP/2 body declares no length at all, and neither does a request a runtime builds
//! from bytes. So when the header is absent the body is read **bounded** to the cap
//! and rebound onto the request. That is not extra work in practice — every
//! generation route reads the whole JSON body anyway — but it is what makes the cap
//! a cap for the client that streams.

use std::pin::Pin;
use std::sync::atomic::Ordering;
use std::sync::Arc;
use std::task::{Context, Poll};

use axum::body::{Body, Bytes};
use axum::extract::Request;
use axum::http::{header, Method};
use axum::response::Response;
use futures::Stream;
use tower::{Layer, Service};

use crate::error::protocol_response;
use crate::middleware::generation::generation_protocol;
use crate::middleware::release::{ReleaseSet, Slot};
use wp_proto::{ErrorOptions, Protocol};

/// The two limits, read from the settings snapshot on every request.
///
/// A trait rather than two numbers because both are **settings**: changing
/// `gateway.maxInflight` in the dashboard has to take effect without a redeploy, so
/// the value is read at request time (`AGENTS.md` §8's registry is the reason).
pub trait Limits: Send + Sync {
    /// The concurrent-generation cap. `0` is not "uncapped": the reader turns it into
    /// `DEFAULT_MAX_INFLIGHT` (256).
    fn max_inflight(&self) -> u32;

    /// The body cap in bytes.
    fn max_body_bytes(&self) -> u64;
}

mod counters;

pub use counters::{AdmissionSnapshot, Counters};


/// The controller: limits, counters and the per-key slot table.
pub struct Admission {
    limits: Arc<dyn Limits>,
    counters: Arc<Counters>,
    keys: crate::middleware::generation::KeyConcurrency,
}

impl Admission {
    /// Build one over the limits.
    pub fn new(limits: Arc<dyn Limits>) -> Self {
        let counters = Arc::new(Counters::default());
        let keys = crate::middleware::generation::KeyConcurrency::with_release_counter(
            counters.released.clone(),
        );
        Self { limits, counters, keys }
    }

    /// The process counters.
    pub fn counters(&self) -> &Arc<Counters> {
        &self.counters
    }

    /// The per-key slot table, shared with `requireCaller`.
    pub fn keys(&self) -> &crate::middleware::generation::KeyConcurrency {
        &self.keys
    }

    /// One row for `/healthz`.
    pub fn snapshot(&self, max_in_flight: u32) -> AdmissionSnapshot {
        AdmissionSnapshot {
            in_flight: self.counters.in_flight.load(Ordering::Relaxed),
            max_in_flight,
            rejected: self.counters.rejected.load(Ordering::Relaxed),
            too_large: self.counters.too_large.load(Ordering::Relaxed),
            released: self.counters.released.load(Ordering::Relaxed),
            keys_holding_a_slot: self.keys.tracked_keys(),
        }
    }

    /// The layer, to be applied to the **finished** router.
    pub fn layer(self: &Arc<Self>) -> AdmissionLayer {
        AdmissionLayer { controller: self.clone() }
    }

    /// The 413 body. `bytes` is the size we know about, which for a header-less body
    /// is "one more than the cap" — the honest statement that we stopped counting.
    fn too_large(&self, protocol: Protocol, bytes: u64, cap: u64) -> Response {
        let message = format!(
            "Request body is {} MB, over the {} MB limit.",
            bytes.div_ceil(1024 * 1024),
            cap / (1024 * 1024)
        );
        protocol_response(
            protocol,
            413,
            &message,
            ErrorOptions::new().code(wp_proto::error::CODE_REQUEST_TOO_LARGE),
        )
    }

    /// The 429 body. `Retry-After: 1` is a hint, not a promise: the cap frees a slot
    /// when some in-flight generation ends, so one second is the right nudge.
    fn at_capacity(&self, protocol: Protocol, cap: u32) -> Response {
        let message = format!(
            "The gateway is at its limit of {cap} concurrent requests. Retry shortly."
        );
        let mut response = protocol_response(protocol, 429, &message, ErrorOptions::new());
        response
            .headers_mut()
            .insert(header::RETRY_AFTER, axum::http::HeaderValue::from_static("1"));
        response
    }

    /// Size first, then capacity: a body we will not accept must not occupy a slot.
    async fn check(&self, request: Request) -> Verdict {
        let Some(protocol) = generation_protocol(request.uri().path()) else {
            return Verdict::Pass(request);
        };
        if request.method() != Method::POST {
            return Verdict::Pass(request);
        }
        let cap = self.limits.max_body_bytes();
        let declared = request
            .headers()
            .get(header::CONTENT_LENGTH)
            .and_then(|value| value.to_str().ok())
            .and_then(|value| value.trim().parse::<u64>().ok())
            .filter(|declared| *declared > 0);
        if let Some(declared) = declared {
            if declared > cap {
                self.counters.too_large.fetch_add(1, Ordering::SeqCst);
                return Verdict::Reject(self.too_large(protocol, declared, cap));
            }
        }

        // No declared size: read the body bounded and rebind it. Reading stops the
        // moment the cap is passed, so a client streaming a gigabyte is not made to
        // finish writing a body that has already been rejected.
        let mut request = request;
        if declared.is_none() {
            let (parts, body) = request.into_parts();
            match axum::body::to_bytes(body, cap as usize).await {
                Ok(bytes) => request = Request::from_parts(parts, Body::from(bytes)),
                Err(_) => {
                    self.counters.too_large.fetch_add(1, Ordering::SeqCst);
                    return Verdict::Reject(self.too_large(protocol, cap.saturating_add(1), cap));
                }
            }
        }

        let cap_in_flight = i64::from(self.limits.max_inflight().max(1));
        if self.counters.in_flight.load(Ordering::SeqCst) >= cap_in_flight {
            self.counters.rejected.fetch_add(1, Ordering::SeqCst);
            return Verdict::Reject(self.at_capacity(protocol, cap_in_flight as u32));
        }

        self.counters.in_flight.fetch_add(1, Ordering::SeqCst);
        let set = Arc::new(ReleaseSet::new());
        let counters = self.counters.clone();
        let released = counters.released.clone();
        let set_for_slot = set.clone();
        let slot = Slot::new(released, move || {
            counters.in_flight.fetch_sub(1, Ordering::SeqCst);
            // The per-key slots `requireCaller` registered while this request was
            // being served. `drain` is idempotent, so a completion-then-drop cannot
            // release a key's slot twice.
            set_for_slot.drain();
        });
        request.extensions_mut().insert(set);
        Verdict::Admitted { request, slot }
    }
}

/// What one admission check decided.
enum Verdict {
    /// Not a generation: untouched, no slot, no body wrap.
    Pass(Request),
    /// Refused before the router saw it.
    Reject(Response),
    /// Admitted, with the slot that must be released when the body ends.
    Admitted { request: Request, slot: Slot },
}

/// The layer. Applied **last**, over the finished router.
#[derive(Clone)]
pub struct AdmissionLayer {
    controller: Arc<Admission>,
}

impl<S> Layer<S> for AdmissionLayer {
    type Service = AdmissionService<S>;

    fn layer(&self, inner: S) -> Self::Service {
        AdmissionService { inner, controller: self.controller.clone() }
    }
}

/// The service that holds and drains the slot.
#[derive(Clone)]
pub struct AdmissionService<S> {
    inner: S,
    controller: Arc<Admission>,
}

impl<S> Service<Request> for AdmissionService<S>
where
    S: Service<Request, Response = Response> + Clone + Send + 'static,
    S::Future: Send + 'static,
    S::Error: Send + 'static,
{
    type Response = Response;
    type Error = S::Error;
    type Future = Pin<Box<dyn std::future::Future<Output = Result<Response, S::Error>> + Send>>;

    /// Ready, always. A `Router` is always ready, and the future below needs to own
    /// its inner service, so the call clones (an `Arc` bump) rather than borrowing
    /// `&mut self` across an await.
    fn poll_ready(&mut self, _cx: &mut Context<'_>) -> Poll<Result<(), Self::Error>> {
        Poll::Ready(Ok(()))
    }

    fn call(&mut self, request: Request) -> Self::Future {
        let controller = self.controller.clone();
        let mut inner = self.inner.clone();
        Box::pin(async move {
            match controller.check(request).await {
                Verdict::Pass(request) => inner.call(request).await,
                Verdict::Reject(response) => Ok(response),
                Verdict::Admitted { request, slot } => match inner.call(request).await {
                    Ok(response) => Ok(counted(response, slot)),
                    Err(err) => {
                        // A handler that failed still consumed a slot, and the error
                        // response is built further out, so it will never pass the
                        // wrapper below. Release here or leak it.
                        slot.release();
                        Err(err)
                    }
                },
            }
        })
    }
}

/// Re-emit a response body through a stream that releases when it ends.
fn counted(response: Response, slot: Slot) -> Response {
    let (parts, body) = response.into_parts();
    Response::from_parts(parts, Body::from_stream(GuardedBody::new(body, slot)))
}

/// A response body that releases exactly once: on completion, on error, or on drop.
struct GuardedBody {
    inner: Pin<Box<dyn Stream<Item = Result<Bytes, axum::Error>> + Send + 'static>>,
    slot: Option<Slot>,
}

impl GuardedBody {
    fn new(body: Body, slot: Slot) -> Self {
        Self { inner: Box::pin(body.into_data_stream()), slot: Some(slot) }
    }
}

impl Stream for GuardedBody {
    type Item = Result<Bytes, axum::Error>;

    fn poll_next(self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<Option<Self::Item>> {
        let this = self.get_mut();
        let polled = this.inner.as_mut().poll_next(cx);
        if matches!(polled, Poll::Ready(None) | Poll::Ready(Some(Err(_)))) {
            // Taking the slot drops it, and `Drop` releases; the explicit release
            // makes the intent read at the point it happens.
            if let Some(slot) = this.slot.take() {
                slot.release();
            }
        }
        polled
    }
}

#[cfg(test)]
mod tests;
