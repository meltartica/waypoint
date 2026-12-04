//! The buffered half of a tool-using turn, and the tool surface both halves share.
//!
//! Split from [`super`] for the 300-line budget along a seam that was already there: the
//! streaming path owns a channel and a surface, this one returns a response. What they
//! share is the *surface* — which tools the model is offered — and that lives here because
//! a divergence between the two paths would be a bug nobody sees until a client switches
//! `stream`, which is exactly the class of bug this port keeps finding.

use std::sync::Arc;

use wp_adapters::router::RoutingAccount;
use wp_features::agent::{merge_tools, run_loop, McpContext};
use wp_features::sandbox::python_tool;
use wp_features::search::web_search_tool;
use wp_stream::Cancellation;
use wp_types::{Caller, ChatRequest, ChatResponse, ToolDefinition};

use crate::state::AppState;

use super::super::{pool_for, Failure, Report, Row};

/// Add the gateway's own tool definitions to what the model is offered.
///
/// Caller tools come first, so a client's own tool keeps its name on a collision: the
/// client is watching and will run it, and a gateway tool that shadowed one would send a
/// call nobody agreed to handle. The built-ins go last and only when the request asked for
/// them, which is exactly what `web_search` and `python` mean on this gateway.
pub(super) fn offer(
    tools: Option<Vec<ToolDefinition>>,
    request: &ChatRequest,
    context: &McpContext,
) -> Option<Vec<ToolDefinition>> {
    let mut offered = merge_tools(tools.as_deref(), &context.tools);
    for tool in builtins(request) {
        if !offered.iter().any(|existing| existing.name == tool.name) {
            offered.push(tool);
        }
    }
    if offered.is_empty() {
        None
    } else {
        Some(offered)
    }
}

/// The built-in tools this request asked for.
///
/// `web_search` and `python` are gateway calls with no `mcp__` prefix, and a request that
/// wants one still has a tool the gateway must run — which is why asking for either enters
/// the loop even with no MCP server configured.
fn builtins(request: &ChatRequest) -> Vec<ToolDefinition> {
    let mut tools = Vec::new();
    if request.web_search == Some(true) {
        tools.push(web_search_tool());
    }
    if request.python == Some(true) {
        tools.push(python_tool());
    }
    tools
}

/// One buffered turn with the gateway's tools available.
///
/// Only called when the request asked for them; a request without any goes through
/// [`super::super::buffered`], which is one provider call and no loop.
pub async fn buffered(
    state: &Arc<AppState>,
    caller: &Caller,
    request: &ChatRequest,
    cancellation: &Cancellation,
    context: &McpContext,
) -> Result<(ChatResponse, Vec<RoutingAccount>), Failure> {
    let mut row = Row::new(caller, &request.model, false);
    // Invariant 4, on this path too: a request whose client is already gone records
    // `client_abort` / 499 and contacts nobody — including no tool server.
    if cancellation.is_cancelled() {
        let failure = Failure::aborted();
        row.failed(state, &failure).await;
        return Err(failure);
    }
    let (accounts, _skipped) = pool_for(state, caller, &request.model).await?;
    let mut request = request.clone();
    request.tools = offer(request.tools.clone(), &request, context);
    // The tenant scope travels on a per-request handle: the trait takes only a request,
    // and a caller's tenant is not part of it.
    let executor = state.features.chat.scoped(caller.tenant_id.clone());
    match run_loop(&executor, state.features.tools.as_ref(), context, request).await {
        Ok(outcome) => {
            row.model = outcome.response.model.clone();
            // A buffered turn has no first delta, so TTFT stays NULL here as well.
            row.success(
                state,
                Report::buffered(
                    outcome.response.provider,
                    outcome.usage,
                    Some(u32::from(outcome.rounds)),
                ),
            )
            .await;
            Ok((outcome.response, accounts))
        }
        Err(err) => {
            let failure = Failure::upstream(err.message().to_owned());
            row.failed(state, &failure).await;
            Err(failure)
        }
    }
}
