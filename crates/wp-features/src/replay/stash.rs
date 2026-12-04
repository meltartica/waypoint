//! Storing the body, and the two policies that decide whether there is one.
//!
//! Ported from `storeRequestBody`/`loadRequestBody` in `services/request-replay.ts`, with the
//! persistence behind [`ReplayStore`] so both policies are testable with no database:
//!
//! - **A `no_log` key stores nothing.** A caller that asked not to be logged is not logged; the
//!   replay body is part of the request log, not a separate courtesy.
//! - **A FAILED request stores a body too.** This one is the reason the policy exists. The body
//!   used to be written only on the success path, so exactly the rows someone wants to retry —
//!   the ones that failed — were the ones with nothing to replay. A 500 that cannot be
//!   reproduced is a report nobody can act on.
//!
//! Writing must never fail a request: a duplicate (the log writer retried) or a store error costs
//! the replay and nothing else, so [`store`] has no error arm.

use crate::replay::ReplayBody;

/// What one write did.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum StoreOutcome {
    /// The body is stored.
    Stored,
    /// Nothing was written: the caller asked not to be logged, or there was no body.
    Skipped,
    /// The store refused it (usually a duplicate request id). Costs the replay only.
    Rejected,
}

/// Where a replay body lives. One row per request, unique on the request id.
#[allow(async_fn_in_trait)] // awaited in place; never boxed as a `dyn`
pub trait ReplayStore {
    /// Store the body for `request_id`, replacing any existing row's content.
    async fn put(&self, request_id: &str, body: &ReplayBody) -> Result<(), String>;

    /// The stored body for a request, when there is one.
    async fn get(&self, request_id: &str) -> Option<ReplayBody>;
}

/// Whether this request's body may be stored at all.
///
/// Takes the two facts that decide it, rather than a caller struct, so the rule reads at every
/// call site: a `no_log` key is never logged, and an outcome is not consulted — **failed
/// requests store a body too**.
pub const fn may_store(no_log: bool, has_body: bool) -> bool {
    !no_log && has_body
}

/// Persist a request's replayable body. Never fails a request.
pub async fn store<S: ReplayStore>(
    store: &S,
    request_id: &str,
    no_log: bool,
    body: Option<&ReplayBody>,
) -> StoreOutcome {
    let Some(body) = body else {
        return StoreOutcome::Skipped;
    };
    if !may_store(no_log, true) {
        return StoreOutcome::Skipped;
    }
    match store.put(request_id, body).await {
        Ok(()) => StoreOutcome::Stored,
        Err(_) => StoreOutcome::Rejected,
    }
}

/// The stored body, or the sentence explaining why there is none.
pub async fn load<S: ReplayStore>(
    store: &S,
    request_id: &str,
) -> Result<ReplayBody, crate::replay::ReplayRefusal> {
    let Some(body) = store.get(request_id).await else {
        return Err(crate::replay::ReplayRefusal::NothingStored);
    };
    if body.truncated {
        return Err(crate::replay::ReplayRefusal::Truncated);
    }
    if body
        .body
        .get("messages")
        .and_then(serde_json::Value::as_array)
        .is_none_or(|messages| messages.is_empty())
    {
        return Err(crate::replay::ReplayRefusal::NoMessages);
    }
    Ok(body)
}

/// The in-memory store: production's contract without a database.
#[derive(Debug, Default)]
pub struct MemoryReplayStore {
    rows: std::sync::Mutex<std::collections::BTreeMap<String, ReplayBody>>,
}

impl MemoryReplayStore {
    /// An empty store.
    pub fn new() -> Self {
        Self::default()
    }
}

impl ReplayStore for MemoryReplayStore {
    async fn put(&self, request_id: &str, body: &ReplayBody) -> Result<(), String> {
        self.rows
            .lock()
            .expect("replay lock")
            .insert(request_id.to_owned(), body.clone());
        Ok(())
    }

    async fn get(&self, request_id: &str) -> Option<ReplayBody> {
        self.rows.lock().expect("replay lock").get(request_id).cloned()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::replay::replayable_body;
    use wp_types::{ChatRequest, Message, MessageContent, MessageRole};

    fn body() -> ReplayBody {
        replayable_body(&ChatRequest {
            model: "gpt-4o".into(),
            messages: vec![Message {
                role: MessageRole::User,
                content: MessageContent::Text("what is 2+2".into()),
                name: None,
                tool_call_id: None,
                tool_calls: None,
            }],
            ..ChatRequest::default()
        })
        .expect("a body")
    }

    /// **The invariant.** A `no_log` key stores nothing: the replay body is part of the request
    /// log, and the caller asked not to be logged.
    #[tokio::test]
    async fn a_no_log_key_stores_nothing() {
        let mem = MemoryReplayStore::new();
        let outcome = store(&mem, "r1", true, Some(&body())).await;
        assert_eq!(outcome, StoreOutcome::Skipped);
        assert!(mem.get("r1").await.is_none());

        assert_eq!(store(&mem, "r2", false, None).await, StoreOutcome::Skipped);
        assert_eq!(store(&mem, "r3", false, Some(&body())).await, StoreOutcome::Stored);
        assert!(mem.get("r3").await.is_some());
    }

    /// **The invariant.** A failed request stores a body too: the caller does not pass an
    /// outcome, because there is no outcome that suppresses the write.
    #[tokio::test]
    async fn a_failed_request_stores_a_body_too() {
        let mem = MemoryReplayStore::new();
        // The same call shape is used for a success and a failure: there is no `outcome`
        // parameter to get wrong.
        assert_eq!(store(&mem, "failed", false, Some(&body())).await, StoreOutcome::Stored);
        let loaded = load(&mem, "failed").await.expect("a replayable body");
        assert!(!loaded.truncated);
        assert_eq!(loaded.body["messages"][0]["content"], serde_json::json!("what is 2+2"));
    }

    /// Loading reports the three refusals distinctly, each with its own sentence.
    #[tokio::test]
    async fn loading_reports_each_refusal() {
        let mem = MemoryReplayStore::new();
        let refusal = load(&mem, "missing").await.expect_err("nothing stored");
        assert_eq!(refusal, crate::replay::ReplayRefusal::NothingStored);

        let mut truncated = body();
        truncated.truncated = true;
        mem.put("big", &truncated).await.unwrap();
        assert_eq!(
            load(&mem, "big").await.expect_err("truncated"),
            crate::replay::ReplayRefusal::Truncated
        );

        let mut empty = body();
        empty.body["messages"] = serde_json::json!([]);
        mem.put("empty", &empty).await.unwrap();
        assert_eq!(
            load(&mem, "empty").await.expect_err("no messages"),
            crate::replay::ReplayRefusal::NoMessages
        );
    }

    /// A store that rejects a write costs the replay and nothing else.
    #[tokio::test]
    async fn a_rejected_write_is_not_an_error() {
        struct Rejecting;
        impl ReplayStore for Rejecting {
            async fn put(&self, _request_id: &str, _body: &ReplayBody) -> Result<(), String> {
                Err("duplicate key".to_owned())
            }
            async fn get(&self, _request_id: &str) -> Option<ReplayBody> {
                None
            }
        }
        assert_eq!(
            store(&Rejecting, "r1", false, Some(&body())).await,
            StoreOutcome::Rejected
        );
    }
}
