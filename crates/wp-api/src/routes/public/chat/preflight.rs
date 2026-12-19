//! Everything that must happen before a provider is contacted, or an answer instead.
//!
//! Split from [`super::completions`] at the function budget, along the seam the invariants
//! already describe: three things can end a chat turn **without** spending a token, and all
//! three sit in front of the provider call.
//!
//! 1. **A `direct` quick answer** ends the turn in this surface's own envelope with zero
//!    usage, and it resolves **before** attachment ingest so a canned answer never pays for
//!    file extraction or a vision call.
//! 2. **An attachment that will not ingest fails the whole request.** A request the caller
//!    believes carried a file, but did not, is the worst outcome available here — worse than
//!    a refused request, because the model will confidently answer about nothing.
//! 3. **The person block is one system message, prepended.** One message and not several,
//!    because providers cache on the request prefix.
//!
//! Returning `Some(response)` means "the turn is over"; `None` means the request is ready.

use std::sync::Arc;

use axum::response::Response;
use serde_json::Value;

use wp_proto::Protocol;
use wp_types::{ChatRequest, Message, MessageContent};

use crate::state::AppState;

use crate::routes::public::common::protocol_error;
use crate::routes::public::seams::Seams;
use super::attachments;
use super::direct_answer;

/// Run the pre-provider stage, answering here instead when the turn ends early.
pub(super) async fn preflight(
    state: &Arc<AppState>,
    seams: &Seams,
    user_id: &str,
    body: &Value,
    request: &mut ChatRequest,
) -> Option<Response> {
    let personalize = body.get("personalize").and_then(Value::as_bool);
    let question = wp_features::person::last_user_text(&request.messages);
    let context = seams.people.context(user_id.to_owned(), personalize).await;
    let personal = wp_features::person::personal_prompt(&context, &question, personalize);

    // Invariant 14: a direct answer ends the turn here, with zero usage and no provider call.
    if let Some(direct) = &personal.direct {
        return Some(direct_answer(request, &direct.body, &direct.title));
    }

    // Invariant 15: ingest before anybody is contacted, and fail the whole request.
    match attachments::block(state, body, &request.model) {
        Ok(Some(prompt)) => attachments::fold_into_messages(&mut request.messages, &prompt),
        Ok(None) => {}
        Err(error) => {
            return Some(protocol_error(Protocol::OpenAi, 400, &error, "attachment_error"));
        }
    }
    if let Some(system) = personal.system {
        request.messages.insert(0, Message {
            role: wp_types::MessageRole::System,
            content: MessageContent::Text(system),
            name: None,
            tool_call_id: None,
            tool_calls: None,
        });
    }
    None
}
