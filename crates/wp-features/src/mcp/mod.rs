//! The public MCP endpoint: the spec's framing rules and the dispatch order that
//! decides which handler a path reaches.
//!
//! Ported from `routes/mcp.ts` (the public half) and the `PROTOCOL_VERSION` export
//! in `services/mcp.ts`. Dashboard CRUD, role checks and Prisma writes belong to
//! `wp-api` and `wp-admin`; what lives here is everything that is a **decision**
//! rather than a query.
//!
//! ## Spec 2025-11-25, as five assertions
//!
//! One endpoint serves `POST` (client→server) and `GET` (server→client stream).
//!
//! - `POST` requires `Accept` to include **both** `application/json` and
//!   `text/event-stream`, else `406`. Not "or": a client that cannot read an SSE
//!   body would receive one it cannot parse, so the spec makes the client declare
//!   both before the server picks.
//! - A JSON-RPC **request** gets `200` with a JSON body.
//! - A **notification or response** (no `id`, or `id: null`) gets **`202` with no
//!   body** — there is nothing to answer, and a `200 {}` would be a lie a client
//!   could try to parse.
//! - `GET /mcp/<slug>` gets **`405`**: this gateway proxies per request and holds
//!   no long-lived upstream stream, so it cannot offer the server→client channel.
//! - An unknown or disabled slug gets `404`, before the body is parsed.
//!
//! ## Route order beats specificity
//!
//! Hono dispatches to the **first** route whose pattern matches, so a literal
//! segment is only preferred over a `:param` when it is declared first. With
//! `POST /:slug` above `POST /check-all`, the dashboard's "check every server"
//! call is read as a slug named `check-all` and answered `406 Not Acceptable` by
//! the public handler — the dashboard endpoint never runs, and the status says
//! nothing about the missing server.
//!
//! [`RouteTable`] therefore exists as data: the documented order is a value, the
//! broken order is a value, and a test shows that the only difference between them
//! is dispatch. Expressing it as a table rather than as a comment is the point —
//! a comment cannot fail.
//!
//! The public endpoint has **no auth**: possession of the slug is the capability.
//! That is recorded here so no future reader adds a token check to the one path
//! that is supposed to be public.



pub mod endpoint;
pub mod jsonrpc;
pub mod health;
pub mod http;
pub mod names;
pub mod process;
pub mod stdio;
pub mod transport;

pub use health::{check_health, HealthResult, STATUS_TTL_MS};
pub use http::{HttpTransport, HttpTransportClient, ReqwestTransportClient};
pub use names::{
    fits_model_grammar, parse_tool_name as parse_mcp_tool_name, tool_name, tool_prefix, valid_slug,
    MCP_TOOL_PREFIX, MCP_TOOL_SEPARATOR, MAX_TOOL_NAME_CHARS,
};
pub use process::{program_and_args, TokioSpawner};
pub use stdio::{Spawner, StdioTransport, STDIO_TIMEOUT};
pub use jsonrpc::{JsonRpcError, JsonRpcMessage};
pub use transport::{
    call_tool_message, initialize_message, list_tools_message, McpServerRecord, McpTransportKind,
    Transport, TransportError, TransportReply,
};

/// The MCP revision this build speaks. Pinned, because a client negotiates on it.
pub const PROTOCOL_VERSION: &str = "2025-11-25";

/// The mount point of the router. Paths arrive with it, the table is written without it.
pub const MOUNT: &str = "mcp";

/// Both media types a `POST` must accept, in the order the TS sent them.
pub const REQUIRED_ACCEPT: [&str; 2] = ["application/json", "text/event-stream"];

/// True when an `Accept` header value admits both required media types.
///
/// Substring rather than a parsed media list: the spec asks for both to be
/// *included*, and a header may carry `q=` weights this gateway has never acted on.
pub fn accept_allows(accept: &str) -> bool {
    REQUIRED_ACCEPT.iter().all(|needed| accept.contains(needed))
}
pub mod route;

pub use route::{DashboardRoute, Method, PublicHandler, Resolution, RouteTable, Segment};

#[cfg(test)]
mod tests {
    use super::*;

    const BOTH: &str = "application/json, text/event-stream";

    /// **The invariant, part one.** `Accept` must include BOTH media types; either one
    /// alone is a 406, and the check happens before the slug is looked up.
    #[test]
    fn accept_must_admit_both_media_types() {
        assert!(accept_allows(BOTH));
        assert!(accept_allows("text/event-stream, application/json;q=0.9"));
        assert!(!accept_allows("application/json"));
        assert!(!accept_allows("text/event-stream"));
        assert!(!accept_allows(""));
    }
}
