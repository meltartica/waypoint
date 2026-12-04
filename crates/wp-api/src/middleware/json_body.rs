//! A write with no body is not a media-type error.
//!
//! `apps/web/src/hooks/useConversations.ts:137` creates a chat with
//! `api.post("/conversations")` — **no body, so axios sends no `Content-Type`** — and
//! the dashboard answered `415 Unsupported Media Type`, because axum's `Json`
//! extractor is chosen by that header and refuses a request without it. The browser
//! reported it as `Failed to load resource: 415`; the conversation was never created.
//!
//! The TypeScript never had this shape of failure: every handler reads its body as
//! `c.req.json().catch(() => ({}))`, so a missing or unparsable body is an **empty
//! object** and the handler's own validation answers 400 with a message naming the
//! field. That is also the more useful answer — "title is required" beats "unsupported
//! media type" for a request whose real problem is that it sent nothing.
//!
//! ## Why a layer and not a fourty-four-extractor edit
//!
//! Every dashboard write handler takes `Json(body): Json<Value>` (44 of them). Changing
//! them one by one is 44 chances to miss the next one, and `AGENTS.md` §9 already
//! records the house rule from `auditMutations()`: register the concern **once, in front
//! of every route**, so a router added later cannot be missing it. A layer is the same
//! decision for the same reason.
//!
//! ## What it refuses to touch
//!
//! It only acts when the request has **genuinely no body**: a `POST`/`PUT`/`PATCH`, no
//! `Content-Type`, and either no `Content-Length` or one that is exactly `0`, and no
//! `Transfer-Encoding` (a chunked body has no length until it arrives, and reading it
//! here to find out would defeat streaming). A request that carries a body is passed
//! through untouched — the body is never read, so nothing about SSE or a 25MB upload
//! changes.

use axum::body::Body;
use axum::extract::Request;
use axum::http::header::{CONTENT_LENGTH, CONTENT_TYPE, TRANSFER_ENCODING};
use axum::http::{HeaderMap, HeaderValue, Method};
use axum::middleware::Next;
use axum::response::Response;

/// The body a bodiless write is given, so a `Json<Value>` handler sees an object.
const EMPTY_OBJECT: &str = "{}";

/// Give a write with no body an empty JSON object, and leave every other request alone.
pub async fn fill_absent_json(request: Request, next: Next) -> Response {
    let request = if absent(&request) {
        substitute(request)
    } else {
        request
    };
    next.run(request).await
}

/// Whether this request is a write that carries no body at all.
fn absent(request: &Request) -> bool {
    is_write(request.method())
        && !request.headers().contains_key(CONTENT_TYPE)
        && !request.headers().contains_key(TRANSFER_ENCODING)
        && declared_length(request.headers()).is_none_or(|length| length == 0)
}

/// The methods a router answers with a body in mind. `DELETE` is deliberately out: the
/// dashboard's deletes carry no body and no handler reads one, so a synthesized `{}`
/// would only be a body nobody asked for.
fn is_write(method: &Method) -> bool {
    matches!(*method, Method::POST | Method::PUT | Method::PATCH)
}

/// `Content-Length` as a number, or `None` when the header is absent or unparsable.
///
/// An unparsable value reads as absent on purpose: the request is malformed either way,
/// and the handler's own validation over `{}` answers something a reader can act on.
fn declared_length(headers: &HeaderMap) -> Option<usize> {
    headers
        .get(CONTENT_LENGTH)?
        .to_str()
        .ok()?
        .trim()
        .parse()
        .ok()
}

/// Swap in the empty object, with the two headers that describe it.
fn substitute(mut request: Request) -> Request {
    let headers = request.headers_mut();
    headers.insert(CONTENT_TYPE, HeaderValue::from_static("application/json"));
    headers.insert(
        CONTENT_LENGTH,
        HeaderValue::from_str(&EMPTY_OBJECT.len().to_string()).expect("two digits at most"),
    );
    *request.body_mut() = Body::from(EMPTY_OBJECT);
    request
}

#[cfg(test)]
mod tests;
