//! Finding and reusing text across conversations: server-side search.
//!
//! ## Why the search is server-side
//!
//! The history list is capped at 200 chats, so a client-side filter would silently fail at
//! exactly the size at which someone starts looking. The query matches the title **or** any
//! message body, scoped to the caller, and a blank query answers an empty list without
//! touching the database — which is also the discriminator that proves
//! `/conversations/search` is a literal and not an `{id}` (`AGENTS.md` §11 trap 13).

use std::sync::Arc;

use axum::extract::{Query, State};
use serde::Deserialize;

use crate::routes::admin::gate::Who;
use crate::routes::admin::respond::{invalid, ok_list, Reply};
use crate::state::AppState;

use super::{item, ConversationListRow};

#[derive(Debug, Deserialize)]
pub(crate) struct SearchQuery {
    #[serde(default)]
    q: String,
}

pub(super) const SEARCH_SQL: &str = "SELECT c.*, k.message_count FROM conversations c \
    LEFT JOIN LATERAL (SELECT count(*)::int8 AS message_count FROM conversation_messages m \
    WHERE m.conversation_id = c.id) k ON true \
    WHERE c.user_id = $1 AND (lower(c.title) LIKE $2 OR EXISTS (\
    SELECT 1 FROM conversation_messages m WHERE m.conversation_id = c.id \
    AND lower(m.content) LIKE $2)) \
    ORDER BY c.updated_at DESC LIMIT 50";

/// Search title and message content. `EXISTS` keeps one row per chat when several messages
/// match.
pub(crate) async fn find(
    who: Who,
    State(state): State<Arc<AppState>>,
    Query(query): Query<SearchQuery>,
) -> Reply {
    let needle = query.q.trim().to_lowercase();
    if needle.is_empty() {
        return Ok(ok_list(Vec::new()));
    }
    if needle.chars().count() > 200 {
        return Err(invalid("INVALID_SEARCH", "That search is too long."));
    }
    let rows = sqlx::query_as::<_, ConversationListRow>(SEARCH_SQL)
        .bind(who.user_id())
        .bind(format!("%{needle}%"))
        .fetch_all(&state.infra.pool)
        .await?;
    let items = rows.iter().map(|row| item(&row.row, row.message_count)).collect();
    Ok(ok_list(items))
}
