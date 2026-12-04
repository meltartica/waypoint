//! Appending a turn — the **only** operation that moves `updated_at` — and how a title is
//! derived from it.
//!
//! The title rules are here rather than in `crud` because they only ever fire on the first
//! turn: [`should_title`] answers "is this the first message of an untitled conversation",
//! and [`title_from`] turns that turn into one line. Keeping them beside the append is what
//! stops a later edit from acquiring a title-derivation of its own.
//!
//! ## Why the title prefers the answer for a thin question
//!
//! "hi" is a real opening message and a useless title: the sidebar would show twelve chats
//! called "hi". So a question with fewer than three words (or under twelve characters) takes
//! the first sentence of the reply instead, and a long question keeps its own words.

use std::sync::Arc;

use axum::extract::{Path, State};
use axum::Json;
use serde_json::Value;
use wp_db::models::conversation::ConversationRow;

use crate::routes::admin::gate::Who;
use crate::routes::admin::respond::{created, invalid, not_found, Reply};
use crate::state::AppState;

use super::{count_messages, item};

/// A title is derived from the **first** turn only, so a rename is never overwritten and a
/// later message cannot retitle the thread out from under the user.
pub(crate) fn should_title(existing_messages: i64, first_user_text: Option<&str>) -> bool {
    existing_messages == 0 && first_user_text.is_some_and(|text| !text.trim().is_empty())
}

/// Reduce a reply to one line that can serve as a title.
pub(crate) fn headline(text: &str) -> String {
    let mut flat = String::with_capacity(text.len());
    let mut in_fence = false;
    for line in text.lines() {
        if line.trim_start().starts_with("```") {
            in_fence = !in_fence;
            continue;
        }
        if !in_fence {
            flat.push_str(line);
            flat.push(' ');
        }
    }
    let flat: String = flat
        .chars()
        .filter(|ch| !matches!(ch, '*' | '_' | '~' | '`' | '#' | '>'))
        .collect();
    let collapsed = flat.split_whitespace().collect::<Vec<&str>>().join(" ");
    if collapsed.is_empty() {
        return String::new();
    }
    // The first sentence, when it ends early enough to be a title.
    if let Some(end) = collapsed.find(". ") {
        if end <= 60 {
            return collapsed[..end].to_owned();
        }
    }
    collapsed
}

/// A title from the first turn: the question when it can stand alone, else the answer.
pub(crate) fn title_from(user_text: &str, answer: Option<&str>) -> String {
    let asked = user_text.split_whitespace().collect::<Vec<&str>>().join(" ");
    let thin = asked.split(' ').count() < 3 || asked.len() < 12;
    let head = if thin {
        headline(answer.unwrap_or_default())
    } else {
        String::new()
    };
    let flat = if head.is_empty() { asked } else { head };
    if flat.is_empty() {
        return "New chat".to_owned();
    }
    if flat.chars().count() <= 60 {
        return flat;
    }
    // Trimmed at a word boundary: a title ending "the gatewa" reads like a bug.
    let cut: String = flat.chars().take(60).collect();
    match cut.rfind(' ') {
        Some(space) if space > 30 => format!("{}…", cut[..space].trim_end()),
        _ => format!("{cut}…"),
    }
}

/// Append one to twenty messages, then title the thread if this was its first turn.
pub(crate) async fn append(
    who: Who,
    State(state): State<Arc<AppState>>,
    Path(id): Path<String>,
    Json(body): Json<Value>,
) -> Reply {
    let messages = body
        .get("messages")
        .and_then(Value::as_array)
        .filter(|rows| !rows.is_empty() && rows.len() <= 20)
        .cloned()
        .ok_or_else(|| invalid("VALIDATION_ERROR", "Send 1 to 20 messages."))?;

    // The ownership read comes before the inserts, so a guessed id cannot append to
    // somebody else's thread (and no orphan row is written first).
    let _existing = sqlx::query_as::<_, ConversationRow>(
        "SELECT * FROM conversations WHERE id = $1 AND user_id = $2",
    )
    .bind(&id)
    .bind(who.user_id())
    .fetch_optional(&state.infra.pool)
    .await?
    .ok_or_else(|| not_found("Conversation"))?;
    let before = count_messages(&state.infra.pool, &id).await?;

    for message in &messages {
        sqlx::query(
            "INSERT INTO conversation_messages (id, conversation_id, role, content, segments, \
             attachments, provider, model, tokens, latency_ms, output_tokens, ttft_ms, created_at) \
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12, now())",
        )
        .bind(uuid::Uuid::new_v4().to_string())
        .bind(&id)
        .bind(message.get("role").and_then(Value::as_str).unwrap_or("user"))
        .bind(message.get("content").and_then(Value::as_str).unwrap_or_default())
        .bind(message.get("segments").cloned().unwrap_or(Value::Null))
        .bind(message.get("attachments").cloned().unwrap_or(Value::Null))
        .bind(message.get("provider").and_then(Value::as_str))
        .bind(message.get("model").and_then(Value::as_str))
        .bind(message.get("tokens").and_then(Value::as_i64).map(|v| v as i32))
        .bind(message.get("latency").and_then(Value::as_i64).map(|v| v as i32))
        .bind(message.get("outputTokens").and_then(Value::as_i64).map(|v| v as i32))
        .bind(message.get("ttftMs").and_then(Value::as_i64).map(|v| v as i32))
        .execute(&state.infra.pool)
        .await?;
    }

    let first_user = messages
        .iter()
        .find(|m| m.get("role").and_then(Value::as_str) == Some("user"))
        .and_then(|m| m.get("content").and_then(Value::as_str));
    let first_answer = messages
        .iter()
        .find(|m| m.get("role").and_then(Value::as_str) == Some("assistant"))
        .and_then(|m| m.get("content").and_then(Value::as_str));

    let title = should_title(before, first_user)
        .then(|| title_from(first_user.unwrap_or_default(), first_answer));
    sqlx::query(
        "UPDATE conversations SET title = COALESCE($3, title), updated_at = now() \
         WHERE id = $1 AND user_id = $2",
    )
    .bind(&id)
    .bind(who.user_id())
    .bind(title)
    .execute(&state.infra.pool)
    .await?;

    let row = sqlx::query_as::<_, ConversationRow>(
        "SELECT * FROM conversations WHERE id = $1 AND user_id = $2",
    )
    .bind(&id)
    .bind(who.user_id())
    .fetch_one(&state.infra.pool)
    .await?;
    Ok(created(item(&row, before + 1)))
}

#[cfg(test)]
mod tests {
    use super::*;

    /// **Invariant 4, second half.** A title is derived only on the first turn, so a rename is
    /// never overwritten and a later message cannot retitle the thread.
    #[test]
    fn a_title_is_derived_only_on_the_first_turn() {
        assert!(should_title(0, Some("how do I deploy this?")));
        assert!(!should_title(1, Some("how do I deploy this?")), "a rename survives");
        assert!(!should_title(0, None), "an empty first turn titles nothing");
        assert!(!should_title(0, Some("   ")));
    }

    /// The title prefers the question, falls back to the answer for a bare greeting, takes the
    /// **first sentence** of that answer, strips markdown and cuts at a word boundary.
    ///
    /// The two answer cases are separate because they are different rules: a heading plus one
    /// sentence has exactly one terminator (at the end), so the whole flattened line is the
    /// first sentence; a two-sentence answer is cut at the first one.
    #[test]
    fn a_title_reads_as_a_question_or_the_opening_of_the_answer() {
        assert_eq!(
            title_from("how do I rotate a gateway key?", None),
            "how do I rotate a gateway key?"
        );
        assert_eq!(
            title_from("hi", Some("## Deploying the gateway\nRun compose up.")),
            "Deploying the gateway Run compose up.",
            "one sentence, terminators aside, is the whole line"
        );
        assert_eq!(
            title_from("hi", Some("Deploy the gateway. Then check the logs.")),
            "Deploy the gateway",
            "a two-sentence answer is cut at the first"
        );
        assert_eq!(headline("**Bold** and `code`"), "Bold and code");
        let long = title_from(&"word ".repeat(40), None);
        assert!(long.ends_with('…'), "{long}");
        assert!(!long.contains("  "), "{long}");
        assert_eq!(title_from("", None), "New chat");
    }
}
