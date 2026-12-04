//! What a **model** can do, as opposed to what an operator looks at.
//!
//! Ported from the eleven `apps/api/src/services/*.ts` modules that give a chat
//! request capabilities rather than a dashboard a screen: MCP (`mcp.ts`,
//! `mcp-agent.ts`, `routes/mcp.ts`), the python sandbox, web search, attachments,
//! the prompt cache, person-shaped context, cron plus the task scheduler,
//! webhooks, legal documents and request replay.
//!
//! ## Why this is a crate and not part of `wp-api`
//!
//! Every module here answers the same question — "what may a model reach" — and
//! none of them needs an axum router to answer it. Keeping them apart from the
//! HTTP wiring is what lets each invariant in `AGENTS.md` §9 have a test that
//! runs with no network, no database and no Docker: rows arrive as parameters and
//! every outbound call arrives as a trait object the test supplies.
//!
//! ## The dependency direction is part of the design
//!
//! The agent loop has to call a model, and `wp-adapters` (which owns the provider
//! router) sits *above* this crate in the workspace order. Depending on it would
//! close the cycle `wp-features → wp-adapters → wp-stream → … → wp-features` and
//! the workspace would stop compiling. So the loop depends on [`ChatExecutor`], a
//! one-method trait [`wp-api`] implements over its router. That is also the seam
//! the tests use: an executor that returns canned turns is what makes the loop's
//! bounds and partitioning provable offline.
//!
//! ## What each module owns
//!
//! | Module | The invariant it encodes |
//! |---|---|
//! | [`mcp`] | spec 2025-11-25 framing, and dispatch order beating specificity |
//! | [`agent`] | gateway vs client tool calls; results in the model's original order |
//! | [`sandbox`] | a down sandbox is a tool **result**, never a failed turn |
//! | [`search`] | search never throws; a failure is `{results: [], note}` |
//! | [`attach`] | the kind comes from magic bytes, never a filename |
//! | [`cache`] | exact match, explicit `temperature: 0`, never an empty answer |
//! | [`person`] | one joined system message in a fixed order; skills survive `personalize: false` |
//! | [`cron`] | five fields, day-of-month OR day-of-week, no names |
//! | [`sched`] | a missing model is a recorded failure that still advances the row |
//! | [`hooks`] | one signed attempt, no retry ladder, never auto-disabled |
//! | [`legal`] | a stored empty array is authoritative |
//! | [`replay`] | a bounded body, and a **failed** request stores one too |
//!
//! ## Deliberately not here
//!
//! Anything that needs a database connection, an HTTP route or a role check. The
//! sandbox has no route by design (it is a client of `PYTHON_SANDBOX_URL`), the
//! MCP public endpoint has no auth by design (possession of the slug is the
//! capability), and the python tool needs no `mcp.invoke` because the container
//! is the boundary rather than a permission.

#![deny(missing_docs)]
#![forbid(unsafe_code)]

pub mod agent;
pub mod attach;
pub mod cache;
pub mod cron;
pub mod hooks;
pub mod legal;
pub mod mcp;
pub mod person;
pub mod replay;
pub mod sandbox;
pub mod sched;
pub mod search;

use wp_types::{ChatRequest, ChatResponse};

pub use agent::{
    has_gateway_tools, partition_tool_calls, LoopOutcome, McpContext, ToolOutput, ToolRunner,
    MAX_MCP_ROUNDS,
};
pub use attach::{ingest_all, ingest_attachment, IngestedAttachment, IngestError};
pub use cache::{cache_key_for, prompt_text_for, CachedAnswer, StoreOutcome};
pub use cron::{cron_error, describe_cron, next_cron_time, parse_cron, ParsedCron};
pub use hooks::{sign_body, Dispatch, WebhookEvent, WebhookEventType, KNOWN_EVENTS};
pub use legal::{documents_from, parse_sections, LegalDocumentInput, LIMITS as LEGAL_LIMITS};
pub use mcp::{
    parse_mcp_tool_name, JsonRpcMessage, McpServerRecord, Transport, TransportReply,
    PROTOCOL_VERSION,
};
pub use person::{personal_prompt, PersonalPrompt, PersonContext, PersonalizationState};
pub use replay::{replayable_body, ReplayBody, REPLAY_BODY_MAX_BYTES};
pub use sandbox::{python_result_to_tool_text, python_tool, PythonRunResult};
pub use sched::{run_task, select_due, ScheduledTask, TaskUpdate, MAX_PER_SWEEP};
pub use search::{results_to_tool_text, web_search, web_search_tool, SearchResponse};

/// Crate name, so the wiring crate can assert it linked the intended artifact.
pub const CRATE: &str = "wp-features";

/// Why one turn produced no answer.
///
/// Deliberately a message and nothing else. The TS modules threw `Error` and the
/// agent loop recorded `err.message`; a richer type here would have to model five
/// providers' error shapes in a crate that never talks to a provider. The one
/// rule is the one `wp-core::error` states for its own `Internal` variant: the
/// message must already be safe to log, i.e. never built from a credential.
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
#[error("{message}")]
pub struct ExecError {
    /// What went wrong, already value-free.
    message: String,
}

impl ExecError {
    /// Build one. `message` must describe the failure, never quote a secret.
    pub fn new(message: impl Into<String>) -> Self {
        Self {
            message: message.into(),
        }
    }

    /// The message, for a recorded failure on a row or a log line.
    pub fn message(&self) -> &str {
        &self.message
    }
}

/// The one thing the agent loop needs from the model layer.
///
/// **One method, buffered.** The loop consumes a *completed* turn: it partitions
/// the tool calls, runs the gateway-owned ones, appends the results and asks
/// again. Streaming belongs to the route, which is the only place that knows the
/// caller's protocol, and a streaming method here would force every executor
/// implementation to be written twice for no caller.
///
/// `wp-api` implements this over the provider router, which is why the loop does
/// not depend on `wp-adapters` (see the module docs on the cycle).
#[allow(async_fn_in_trait)] // awaited in place; never boxed as a `dyn`
pub trait ChatExecutor {
    /// Run one buffered turn and return the completed response.
    ///
    /// An `Err` means the turn produced nothing at all. A tool the model asked
    /// for is **not** an error: it arrives as `tool_calls` on an `Ok` response,
    /// which is what makes the loop continue rather than abort.
    async fn run_turn(&self, request: ChatRequest) -> Result<ChatResponse, ExecError>;
}
