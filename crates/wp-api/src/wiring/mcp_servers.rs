//! `mcp_servers` reads, and the transport that answers whichever row asks.
//!
//! Two seams in one file because they answer the same question — *which* server, and
//! *over what* — and splitting them would put the row-to-record conversion in one
//! place and the dispatch in another with nothing to keep them honest.
//!
//! ## `enabled` and `invocable` are applied here, not by the caller
//!
//! [`context`] reads only rows where **both** are true, and [`load_context`] applies
//! the same filter a second time on the records. That is deliberate belt and braces:
//! this is the only place a chat request can acquire a tool surface, so a SQL change
//! that dropped `AND invocable` would still not make a registered-but-non-invocable
//! server callable by a model.
//!
//! ## A listing failure is data
//!
//! [`collect_invocable_tools`] returns the tools **and** the per-server failures. One
//! unreachable server must not deny the model every other server's tools, so this
//! never answers an error: a broken server shows up in `context.errors` and the turn
//! continues without it.
//!
//! ## The transport is chosen per row
//!
//! A row says `stdio` or `http`, and that decides which transport answers — the same
//! branch [`crate::wiring::tool_runner`] makes for a single call. Both live here so
//! the two cannot disagree about which kind of server a row is.

use futures::future::BoxFuture;
use sqlx::PgPool;
use wp_db::models::mcp_server::McpServerRow;
use wp_features::agent::{collect_invocable_tools, load_context, McpContext};
use wp_features::mcp::http::{HttpTransport, ReqwestTransportClient};
use wp_features::mcp::jsonrpc::JsonRpcMessage;
use wp_features::mcp::process::TokioSpawner;
use wp_features::mcp::stdio::StdioTransport;
use wp_features::mcp::transport::{
    McpServerRecord, McpTransportKind, Transport, TransportError, TransportReply,
};

use crate::wiring::tool_runner::McpServers;

/// One server by slug, for a tool call the model has already made.
///
/// `enabled` is in the query because a disabled server is not dialled at all: a stale
/// client config naming it must fail as "no such server", not by reaching it and
/// being refused one layer later.
const BY_SLUG: &str = "SELECT * FROM mcp_servers WHERE slug = $1 AND enabled = true LIMIT 1";

/// Every server a **model** may call. Both switches, never either.
const INVOCABLE: &str =
    "SELECT * FROM mcp_servers WHERE enabled AND invocable ORDER BY created_at ASC";

/// `McpServers` over Postgres.
pub struct PgMcpServers {
    pool: PgPool,
}

impl PgMcpServers {
    /// Build it from the pool the rest of the state shares.
    pub fn new(pool: PgPool) -> Self {
        Self { pool }
    }
}

impl McpServers for PgMcpServers {
    fn by_slug<'a>(&'a self, slug: &'a str) -> BoxFuture<'a, Option<McpServerRecord>> {
        Box::pin(async move {
            let row = match sqlx::query_as::<_, McpServerRow>(BY_SLUG)
                .bind(slug)
                .fetch_optional(&self.pool)
                .await
            {
                Ok(row) => row,
                // A read failure is "no such server" for this call: the model gets a
                // tool result saying so, which is the same answer it gets for an
                // unknown slug, and no account is touched.
                Err(err) => {
                    tracing::warn!(error = %err, slug, "mcp server lookup failed");
                    return None;
                }
            };
            row.as_ref().map(McpServerRecord::from)
        })
    }
}

/// The transport that answers per row.
pub struct AnyTransport {
    stdio: StdioTransport<TokioSpawner>,
    http: HttpTransport<ReqwestTransportClient>,
}

impl AnyTransport {
    /// Build it around the process-wide HTTP client, so a listing does not open a
    /// fresh connection pool per call.
    pub fn new(http: ReqwestTransportClient) -> Self {
        Self {
            stdio: StdioTransport::new(TokioSpawner),
            http: HttpTransport::new(http),
        }
    }
}

impl Transport for AnyTransport {
    async fn send(
        &self,
        server: &McpServerRecord,
        message: &JsonRpcMessage,
        session_id: Option<&str>,
    ) -> Result<TransportReply, TransportError> {
        match server.transport {
            McpTransportKind::Stdio => self.stdio.send(server, message, session_id).await,
            McpTransportKind::Http => self.http.send(server, message, session_id).await,
        }
    }
}

/// The tool surface for one request.
///
/// `requested` is the client's own list of slugs; an empty or absent list means every
/// invocable server, and an unknown slug is **dropped rather than refused** — a stale
/// entry in a client's config must not fail the whole request. Returns an empty
/// context when the database cannot be read, which is "no tools this turn" and a turn
/// that still runs.
pub async fn context(
    pool: &PgPool,
    transport: &AnyTransport,
    requested: Option<&[String]>,
) -> McpContext {
    let rows = match sqlx::query_as::<_, McpServerRow>(INVOCABLE)
        .fetch_all(pool)
        .await
    {
        Ok(rows) => rows,
        Err(err) => {
            tracing::warn!(error = %err, "mcp tool surface could not be read");
            return McpContext::default();
        }
    };
    let Some(mut context) = load_context(true, requested, &rows) else {
        return McpContext::default();
    };
    let (tools, errors) = collect_invocable_tools(transport, &context.servers).await;
    context.tools = tools;
    context.errors = errors;
    context
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The transport travels inside a route's future, so it has to be `Send + Sync`.
    /// Written as a function rather than an assertion because that is what the bound
    /// is: `Transport` alone does not require either.
    #[test]
    fn the_transport_satisfies_the_bounds_a_route_needs() {
        fn assert_send_sync<T: Send + Sync>(_: &T) {}
        let transport = AnyTransport::new(ReqwestTransportClient::new(reqwest::Client::new()));
        assert_send_sync(&transport);
    }

    /// A database this process cannot reach is **no tools**, not a failed turn. The
    /// agent loop would otherwise need an error arm for a case where the honest answer
    /// is "carry on without MCP".
    #[tokio::test]
    async fn an_unreachable_database_yields_no_tool_surface() {
        // A short acquire timeout: the point is the answer, not sqlx's patience, and a
        // 30-second default would make this the slowest test in the suite.
        let pool = sqlx::postgres::PgPoolOptions::new()
            .max_connections(1)
            .acquire_timeout(std::time::Duration::from_millis(200))
            .connect_lazy("postgres://nobody@127.0.0.1:1/nothing")
            .expect("a lazy pool needs no server");
        let transport = AnyTransport::new(ReqwestTransportClient::new(reqwest::Client::new()));
        let context = context(&pool, &transport, None).await;
        assert!(context.tools.is_empty());
        assert!(context.servers.is_empty());
        assert!(context.errors.is_empty());
    }

    /// Both switches are in the query, so a future edit that drops one is caught by a
    /// test rather than by a model spawning a process nobody enabled.
    #[test]
    fn the_tool_surface_query_requires_both_switches() {
        assert!(INVOCABLE.contains("enabled AND invocable"));
        assert!(BY_SLUG.contains("enabled = true"));
    }
}
