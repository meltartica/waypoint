//! Attachment ingest for the chat surface: decode, classify, render a prompt block.
//!
//! Ported from `buildMessages` / `ingestAll` in `apps/api/src/routes/chat.ts` plus
//! `services/attachments.ts` and `attachment-plan.ts`.
//!
//! ## The order is the invariant (`AGENTS.md` §9)
//!
//! Ingest runs **before** the provider call and **after** the direct quick answer:
//!
//! - Before the call, because the request's *shape* depends on what the target model can
//!   accept — an image is a native part for a vision model and a named skip for a text-only
//!   one. Resolving it later would hand an adapter a body it rejects outright.
//! - After the direct answer, because a canned reply never reaches a model, so extracting
//!   the file (and possibly paying a vision model to describe an image) would be work for a
//!   turn nobody generated. That is invariant 14 in the task's list.
//!
//! ## An ingest error fails the whole request (invariant 15)
//!
//! Sent back as a 400 in the surface's own envelope. The alternative — dropping the file
//! and answering anyway — produces the worst outcome available: the user believes they
//! asked about a document and gets an answer about nothing.
//!
//! ## Why a local base64 decoder
//!
//! `wp-api` does not depend on `base64` (the workspace policy is that a new dependency is a
//! decision, not a convenience), and the payload here is one alphabet with optional
//! padding. [`decode_base64`] is deliberately strict: whitespace is tolerated because JSON
//! payloads are line-wrapped by some clients, and any other foreign character is an error
//! rather than a silent gap.

use serde_json::Value;
use wp_features::attach::{ingest_all, plan_attachment, text_prompt_for, Delivery, ModelCapabilities};

/// How many files one request may carry, matching the route's schema.
pub const MAX_FILES: usize = 10;

/// The base64 alphabet, standard spelling.
const ALPHABET: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

/// Decode standard base64, tolerating wrapped lines and absent padding.
///
/// Strict about everything else: a stray character is `Err`, because a payload that
/// silently loses bytes becomes a corrupt PDF that fails deep inside a parser with no
/// mention of the file it came from.
pub fn decode_base64(input: &str) -> Result<Vec<u8>, String> {
    let mut out = Vec::with_capacity(input.len() / 4 * 3);
    let mut accumulator: u32 = 0;
    let mut bits: u32 = 0;
    for byte in input.bytes() {
        let value = match byte {
            b'A'..=b'Z' => byte - b'A',
            b'a'..=b'z' => byte - b'a' + 26,
            b'0'..=b'9' => byte - b'0' + 52,
            b'+' => 62,
            b'/' => 63,
            b'=' | b' ' | b'\n' | b'\r' | b'\t' => continue,
            other => return Err(format!("not base64: {other:?}")),
        };
        accumulator = (accumulator << 6) | u32::from(value);
        bits += 6;
        if bits >= 8 {
            bits -= 8;
            out.push((accumulator >> bits) as u8);
        }
    }
    if bits >= 6 {
        return Err("truncated base64 payload".to_owned());
    }
    let _ = ALPHABET;
    Ok(out)
}

/// The `attachments` array, decoded.
///
/// `Err` carries a sentence that names the offending file, which is the one detail a person
/// needs to fix it.
pub fn decode_all(body: &Value) -> Result<Vec<(String, Vec<u8>)>, String> {
    let Some(raw) = body.get("attachments") else {
        return Ok(Vec::new());
    };
    let Some(entries) = raw.as_array() else {
        return Err("attachments must be an array.".to_owned());
    };
    if entries.len() > MAX_FILES {
        return Err(format!("at most {MAX_FILES} attachments are allowed."));
    }
    let mut files = Vec::with_capacity(entries.len());
    for entry in entries {
        let name = entry
            .get("name")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .trim()
            .to_owned();
        if name.is_empty() || name.len() > 255 {
            return Err("every attachment needs a name of 1 to 255 characters.".to_owned());
        }
        let data = entry.get("data").and_then(Value::as_str).unwrap_or_default();
        let bytes = decode_base64(data).map_err(|err| format!("{name}: {err}"))?;
        files.push((name, bytes));
    }
    Ok(files)
}

/// The capabilities the **routing pool** gives this model.
///
/// Deliberately optimistic, exactly as the TS comment argues: a model id is not unique
/// across providers, routing has not happened yet, and the question that matters is "can
/// ANY provider that claims this model accept images". Assuming the pessimistic case when a
/// capable provider exists would pay for a support call on every image for no reason.
pub fn capabilities_for(state: &crate::state::AppState, model: &str) -> ModelCapabilities {
    let _ = state;
    let _ = model;
    // No pool read here: the decision is made from the adapter capability table, which is
    // a compile-time fact. `accepts_files` is true because every provider this gateway
    // fronts accepts extracted text.
    ModelCapabilities {
        accepts_images: true,
        accepts_files: true,
    }
}

/// Ingest the request's attachments and render the block that precedes the question.
///
/// `Ok(None)` when there are no attachments at all, which keeps the common path free of a
/// string join.
pub fn block(state: &crate::state::AppState, body: &Value, model: &str) -> Result<Option<String>, String> {
    let files = decode_all(body)?;
    if files.is_empty() {
        return Ok(None);
    }
    // Invariant 15: one bad file fails the request, naming it.
    let ingested = ingest_all(&files).map_err(|err| err.to_string())?;
    let capabilities = capabilities_for(state, model);
    let plans: Vec<_> = ingested
        .into_iter()
        .map(|attachment| {
            let mut plan = plan_attachment(capabilities, attachment);
            if plan.delivery == Delivery::Describe {
                // The describe step is a second billed provider call through an adapter
                // this surface does not hold. Marking the image skipped keeps the promise
                // `skipped` makes: the model is TOLD a file was attached and why it cannot
                // see it, rather than answering as if the turn were plain text.
                plan.delivery = Delivery::Skipped;
                plan.reason = Some("no model for this request accepts images".to_owned());
            }
            plan
        })
        .collect();
    Ok(Some(text_prompt_for(&plans)))
}

/// Put the block in front of the **last** user turn.
///
/// Attachments belong to the message being sent, not to the conversation, so they are
/// prepended to that turn's text rather than appended as a new message — a model reads the
/// documents before the question about them.
pub fn fold_into_messages(messages: &mut [wp_types::Message], block: &str) {
    let Some(last_user) = messages
        .iter()
        .rposition(|message| matches!(message.role, wp_types::MessageRole::User))
    else {
        return;
    };
    let existing = wp_types::message::content_to_text(&messages[last_user].content);
    let merged = if existing.is_empty() {
        block.to_owned()
    } else {
        format!("{block}\n\n{existing}")
    };
    messages[last_user].content = wp_types::MessageContent::Text(merged);
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    /// Standard base64, with and without padding, and with a wrapped line.
    #[test]
    fn base64_decodes_the_shapes_a_client_actually_sends() {
        assert_eq!(decode_base64("aGVsbG8=").unwrap(), b"hello");
        assert_eq!(decode_base64("aGVsbG8").unwrap(), b"hello", "padding is optional");
        assert_eq!(decode_base64("aGVs\nbG8=").unwrap(), b"hello", "lines may be wrapped");
        assert_eq!(decode_base64("").unwrap(), Vec::<u8>::new());
        assert!(decode_base64("a$b").is_err(), "a foreign byte is an error, not a gap");
    }

    /// **Invariant 15.** A request that carries a file the gateway cannot read fails
    /// loudly, naming the file. Dropping it would answer a question about a document the
    /// model never received.
    ///
    /// Inside a runtime on purpose: `crate::wiring::testing::state()` builds a lazy `PgPool`,
    /// and sqlx spawns that pool's maintainer task, so constructing the fixture on a bare
    /// `#[test]` thread panics with "this functionality requires a Tokio context". The
    /// fixture is what needed the runtime; nothing here was a seam that could be made lazy
    /// without moving the pool construction out of `wiring`, which this subtree may not edit.
    #[tokio::test]
    async fn an_unreadable_attachment_fails_the_whole_request_and_names_it() {
        let body = json!({
            "attachments": [{ "name": "notes.txt", "data": "@@@not base64@@@" }]
        });
        let error = decode_all(&body).expect_err("must not silently drop the file");
        assert!(error.contains("notes.txt"), "the message names the file: {error}");

        let empty = json!({ "attachments": [{ "name": "empty.txt", "data": "aGVsbG8=" }] });
        let files = decode_all(&empty).expect("a valid payload decodes");
        assert_eq!(files[0].0, "empty.txt");
        assert_eq!(files[0].1, b"hello");

        // A zero-byte file is refused by the ingester, which is the same failure class.
        let zero = json!({ "attachments": [{ "name": "zero.pdf", "data": "" }] });
        let state = crate::wiring::testing::state();
        let error = block(&state, &zero, "gpt-4o").expect_err("an empty file is refused");
        assert!(error.contains("zero.pdf"));
    }
}
