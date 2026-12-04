//! The two MCP health buttons: one server, and every server.
//!
//! The protocol work is `wp_features::mcp::health::check_health` — `initialize` then
//! `tools/list`, and nothing else, because a `tools/call` with empty arguments fails
//! required-field validation on most servers and paints a healthy one red
//! (`AGENTS.md` §9). This file owns three decisions:
//!
//! 1. **Which transport a row gets.** A stdio row spawns a local process with the API's
//!    privileges; an http row is one `POST`. The row decides, never a request parameter,
//!    and an unparsable `transport` string already defaulted to http when the record was
//!    projected.
//! 2. **Persisting the verdict.** A probe writes `status`, `statusMessage`, `toolCount` and
//!    `lastCheckedAt`, so a failure survives the page refresh instead of vanishing with the
//!    request that found it. `"ok"` and `"error"` are the TS spellings.
//! 3. **Never rejecting the batch.** A sweep where one hung server fails the whole answer is
//!    useless exactly when something is broken, so each row is checked and recorded
//!    independently and the count is what reports.

use std::sync::Arc;

use axum::extract::{Path, State};
use serde_json::{json, Value};

use wp_db::models::mcp_server::McpServerRow;
use wp_features::mcp::health::{check_health, HealthResult};
use wp_features::mcp::http::HttpTransport;
use wp_features::mcp::stdio::StdioTransport;
use wp_features::mcp::transport::{McpServerRecord, McpTransportKind};
use wp_features::mcp::process::TokioSpawner;

use crate::routes::admin::gate::{McpManage, McpView};
use crate::routes::admin::respond::{not_found, ok, Reply};
use crate::routes::admin::ops::mcp::mcp_json;
use crate::state::AppState;

/// One server, by id, and only the caller's own.
const ONE: &str = "SELECT * FROM mcp_servers WHERE id = $1 AND user_id = $2";

/// Every server the caller registered. Not the whole table: a probe spawns processes, so a
/// sweep over other people's rows would let one operator run another's commands.
const MINE: &str = "SELECT * FROM mcp_servers WHERE user_id = $1 ORDER BY created_at ASC";

/// Store a verdict. `status` is the text column the dashboard already reads.
const MARK: &str = "UPDATE mcp_servers SET status = $2, status_message = $3, tool_count = $4, \
                    last_checked_at = now(), updated_at = now() WHERE id = $1 RETURNING *";

/// Probe one server and store the result.
pub(crate) async fn probe(
    who: McpManage,
    State(state): State<Arc<AppState>>,
    Path(id): Path<String>,
) -> Reply {
    let row: Option<McpServerRow> = sqlx::query_as(ONE)
        .bind(&id)
        .bind(who.user_id())
        .fetch_optional(&state.infra.pool)
        .await?;
    let row = row.ok_or_else(|| not_found("Server"))?;
    let (health, stored) = check_and_store(&state, &row).await?;
    Ok(who.acted(ok(json!({
        "ok": health.ok,
        "message": health.message,
        "toolCount": health.tool_count,
        // The raw row is returned for the detail view: the caller needs to see WHAT the
        // server said and when it last answered, not just pass or fail.
        "server": mcp_json(&stored, state.now_ms()),
    }))))
}

/// Probe every server the caller registered, and report the tally.
pub(crate) async fn check_all(who: McpView, State(state): State<Arc<AppState>>) -> Reply {
    let rows: Vec<McpServerRow> = sqlx::query_as(MINE)
        .bind(who.user_id())
        .fetch_all(&state.infra.pool)
        .await?;
    // Only stored verdicts are counted. A check whose write failed did not reach the
    // table, so counting it would report a status the dashboard cannot show.
    let mut recorded: Vec<HealthResult> = Vec::with_capacity(rows.len());
    for row in &rows {
        // A failed check is a red status, already: `check_health` answers rather than
        // throwing, so the only failure left is the write, and a row that cannot be
        // recorded is skipped instead of aborting the sweep.
        match check_and_store(&state, row).await {
            Ok((health, _)) => recorded.push(health),
            Err(err) => {
                tracing::warn!(server = %row.slug, error = err.message(), "could not record an MCP health result");
            }
        }
    }
    Ok(ok(tally(&recorded)))
}

/// Check one row over its own transport, then store the verdict.
///
/// Returns the health result and the row as it now stands, so the route can answer without
/// a second read.
async fn check_and_store(
    state: &AppState,
    row: &McpServerRow,
) -> Result<(HealthResult, McpServerRow), crate::error::ApiError> {
    let record = McpServerRecord::from(row);
    let health = dial(state, &record).await;
    let stored: McpServerRow = sqlx::query_as(MARK)
        .bind(&row.id)
        .bind(if health.ok { "ok" } else { "error" })
        .bind(&health.message)
        .bind(health.tool_count.map(|count| count as i32))
        .fetch_one(&state.infra.pool)
        .await?;
    Ok((health, stored))
}

/// One health check over whichever transport the row declares.
///
/// `tokio::spawn_blocking` is not used: `StdioTransport` already runs the child on the
/// runtime and kills it on drop, and the ceiling is the stdio module's own thirty seconds.
async fn dial(state: &AppState, record: &McpServerRecord) -> HealthResult {
    match record.transport {
        McpTransportKind::Stdio => {
            let transport = StdioTransport::new(TokioSpawner);
            check_health(&transport, record).await
        }
        McpTransportKind::Http => {
            let transport =
                HttpTransport::new((*state.features.mcp_http).clone());
            check_health(&transport, record).await
        }
    }
}

/// The shape the dashboard's "check every server" answer takes, so a caller counting greens
/// and reds cannot disagree with what was stored.
pub(crate) fn tally(results: &[HealthResult]) -> Value {
    let green = results.iter().filter(|health| health.ok).count();
    json!({
        "checked": results.len(),
        "ok": green,
        "failed": results.len() - green,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The tally is the stored truth: every result is counted exactly once, and the three
    /// numbers add up, so a sweep cannot report more greens than it checked.
    #[test]
    fn the_tally_counts_every_result_exactly_once() {
        let mixed = vec![
            HealthResult::tools(2),
            HealthResult::failed("connect refused"),
            HealthResult::failed("1 tool is not a list"),
        ];
        let counted = tally(&mixed);
        assert_eq!(counted["checked"], json!(3));
        assert_eq!(counted["ok"], json!(1));
        assert_eq!(counted["failed"], json!(2));
        assert_eq!(tally(&[]), json!({"checked": 0, "ok": 0, "failed": 0}));
    }
}
