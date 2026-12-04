//! Footer markers: `{terms}`, `{privacy}`, `{cookies}` — and the sentence they live in.
//!
//! Ported from `footerToken`/`footerTokens`/`appendFooterToken`/`removeFooterToken`/
//! `validateFooter` in `services/legal-text.ts`. The marker **is the document's key**, so
//! adding a policy needs no new token syntax and the footer can name a document that did not
//! exist when the footer was written.
//!
//! ## Why the footer is a sentence with markers rather than a link list
//!
//! A footer that names its documents inline ("our {terms} and {privacy}") stays a sentence the
//! operator can rewrite, reorder or translate, while the documents remain clickable. A plain
//! string with the links appended would put them wherever the software decided, which is the
//! part an operator would most want to move.
//!
//! ## Validation runs in both directions
//!
//! - A marker naming a document that does not exist renders as a link to nothing.
//! - A document the sentence never mentions has **no way to be opened** from the login page,
//!   so the operator would have written a policy nobody can read.
//!
//! Both are refusals, and each names the marker to add or remove.
//!
//! ## Deleting a document must strip its marker *with the joining punctuation*
//!
//! A plain replace is not enough, because the markers sit inside a sentence and a list. The
//! default footer is "our {terms} and {privacy}.", so removing the terms marker with a bare
//! replace leaves "our and {privacy}." — a sentence with a conjunction pointing at nothing. The
//! rules below remove the marker together with the list punctuation that joined it, and the
//! first one that applies wins:
//!
//! ```text
//! ", {x} and "  ->  " and "     a middle item of a three-item list
//! "{x} and "    ->  ""          the first item of a list
//! " and {x}"    ->  ""          the last item of a list
//! ", {x}"       ->  ""          a comma-separated item
//! "{x}"         ->  ""          a marker on its own
//! ```
//!
//! The key is already constrained to `[a-z0-9-]` by `validate_document_id`, so no escaping is
//! needed before it is searched for.

use crate::legal::{validate_document_id, LIMITS};

/// The marker for one document key.
pub fn footer_token(id: &str) -> String {
    format!("{{{id}}}")
}

/// Every document key the footer mentions, in the order it mentions them, deduped.
pub fn footer_tokens(text: &str) -> Vec<String> {
    let mut ids: Vec<String> = Vec::new();
    let bytes = text.as_bytes();
    let mut index = 0;
    while index < bytes.len() {
        if bytes[index] == b'{' {
            if let Some(close) = text[index + 1..].find('}') {
                let candidate = &text[index + 1..index + 1 + close];
                if validate_document_id(candidate).is_ok() {
                    let id = candidate.to_ascii_lowercase();
                    if !ids.contains(&id) {
                        ids.push(id);
                    }
                }
                index += close + 2;
                continue;
            }
        }
        index += 1;
    }
    ids
}

/// Append a marker to the footer sentence.
///
/// The marker goes **before** a closing full stop when there is one, because "agree to our
/// Terms, Privacy, Cookies." is a sentence and "agree to our Terms and Privacy. {cookies}" is
/// not.
pub fn append_footer_token(text: &str, id: &str) -> String {
    if footer_tokens(text).iter().any(|existing| existing == id) {
        return text.to_owned();
    }
    let token = footer_token(id);
    let trimmed = text.trim_end();
    if trimmed.is_empty() {
        return token;
    }
    let last = trimmed.chars().next_back().unwrap_or(' ');
    if matches!(last, '.' | '!' | '?') {
        let head = trimmed[..trimmed.len() - last.len_utf8()].trim_end();
        return format!("{head}, {token}{last}");
    }
    format!("{trimmed} {token}")
}

/// Remove a marker from the footer sentence, and tidy what it leaves behind.
pub fn remove_footer_token(text: &str, id: &str) -> String {
    let token = footer_token(id);
    let Some(position) = text.find(&token) else {
        return text.trim().to_owned();
    };
    let before = &text[..position];
    let after = &text[position + token.len()..];
    let comma_before = before.ends_with(", ");
    // The original spelling of the conjunction is kept, so a capitalised sentence stays one.
    let conjunction_after = conjunction_at_start(after).map(|_| &after[..5]);
    let conjunction_before = conjunction_at_end(before).is_some();

    let (start, end, keep) = match (comma_before, conjunction_before, conjunction_after) {
        // A middle item: ", {x} and " becomes " and ".
        (true, _, Some(word)) => (position - 2, position + token.len() + 5, word),
        // The first item of a list: "{x} and " disappears.
        (false, _, Some(_)) => (position, position + token.len() + 5, ""),
        // The last item of a list: " and {x}" disappears.
        (_, true, _) => (position.saturating_sub(5), position + token.len(), ""),
        // A comma-separated item.
        (true, false, None) => (position - 2, position + token.len(), ""),
        // A marker on its own.
        _ => (position, position + token.len(), ""),
    };
    let mut next = String::with_capacity(text.len());
    next.push_str(&text[..start]);
    next.push_str(keep);
    next.push_str(&text[end..]);
    tidy(&next)
}

/// A conjunction at the very start of `text`, spelled ` and ` or ` or `.
fn conjunction_at_start(text: &str) -> Option<&'static str> {
    [" and ", " or "]
        .into_iter()
        .find(|word| text.len() >= word.len() && text[..word.len()].eq_ignore_ascii_case(word))
}

/// A conjunction at the very end of `text`.
fn conjunction_at_end(text: &str) -> Option<&'static str> {
    [" and ", " or "].into_iter().find(|word| {
        text.len() >= word.len() && text[text.len() - word.len()..].eq_ignore_ascii_case(word)
    })
}

/// Collapse the whitespace and dangling punctuation a removal leaves behind.
fn tidy(text: &str) -> String {
    let mut spaced = String::with_capacity(text.len());
    let mut pending_space = false;
    for character in text.chars() {
        if character.is_whitespace() {
            pending_space = true;
            continue;
        }
        // No space before punctuation.
        if pending_space && !spaced.is_empty() && !matches!(character, '.' | ',' | ';' | ':' | '!' | '?') {
            spaced.push(' ');
        }
        pending_space = false;
        spaced.push(character);
    }
    // A comma or semicolon with nothing after it before a full stop is noise.
    let mut cleaned = String::with_capacity(spaced.len());
    let chars: Vec<char> = spaced.chars().collect();
    for (index, character) in chars.iter().enumerate() {
        if matches!(character, ',' | ';' | ':') {
            let next = chars[index + 1..]
                .iter()
                .find(|candidate| !candidate.is_whitespace());
            if matches!(next, None | Some('.' | '!' | '?')) {
                continue;
            }
        }
        cleaned.push(*character);
    }
    cleaned.trim().to_owned()
}

/// Validate the footer sentence against the documents that exist.
///
/// Two rules, and both are about reachability rather than style: an unknown marker is a link to
/// nothing, and a missing marker is a document nobody can open.
pub fn validate_footer(text: &str, ids: &[String]) -> Result<String, String> {
    let text = text.replace("\r\n", "\n").trim().to_owned();
    if text.is_empty() {
        return Err(
            "Write the sentence shown under the form, with a marker for each document.".to_owned(),
        );
    }
    if text.chars().count() > LIMITS.footer {
        return Err(format!("Keep the footer under {} characters.", LIMITS.footer));
    }
    let mentioned = footer_tokens(&text);
    let unknown: Vec<&String> = mentioned
        .iter()
        .filter(|id| !ids.iter().any(|known| known == *id))
        .collect();
    if !unknown.is_empty() {
        let names: Vec<String> = unknown.iter().map(|id| format!("\"{id}\"")).collect();
        return Err(format!(
            "There is no document called {}. Remove {} or add the document first.",
            names.join(" or "),
            if unknown.len() > 1 { "those markers" } else { "that marker" }
        ));
    }
    let missing: Vec<&String> = ids
        .iter()
        .filter(|id| !mentioned.iter().any(|mentioned| mentioned == *id))
        .collect();
    if !missing.is_empty() {
        let markers: Vec<String> = missing.iter().map(|id| footer_token(id)).collect();
        return Err(format!(
            "Include {} where {}; without {} be opened from this page.",
            markers.join(" and "),
            if missing.len() > 1 { "those links go" } else { "that link goes" },
            if missing.len() > 1 {
                "them those documents cannot"
            } else {
                "it that document cannot"
            }
        ));
    }
    Ok(text)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::legal::footer::DEFAULT_FOOTER_TEXT;

    fn ids() -> Vec<String> {
        vec!["terms".to_owned(), "privacy".to_owned()]
    }

    /// **The invariant, one direction.** Markers are found in order and deduped, and a brace
    /// that is not a valid key is not a marker.
    #[test]
    fn markers_are_found_in_order_and_deduped() {
        assert_eq!(
            footer_tokens("our {terms} and {privacy}, see {terms}"),
            vec!["terms".to_owned(), "privacy".to_owned()]
        );
        assert!(footer_tokens("{Not A Key} {#} {}").is_empty());
    }

    /// **The invariant, the other direction.** A marker with no document, and a document with
    /// no marker, are both refusals.
    #[test]
    fn validation_compares_markers_and_documents_in_both_directions() {
        assert_eq!(
            validate_footer("our {terms} and {privacy}.", &ids()).unwrap(),
            "our {terms} and {privacy}."
        );
        let error = validate_footer("our {terms}, {privacy} and {cookies}.", &ids()).unwrap_err();
        assert!(error.contains("no document called \"cookies\""), "{error}");

        let error = validate_footer("our {terms}.", &ids()).unwrap_err();
        assert!(error.contains("{privacy}") && error.contains("cannot"), "{error}");
        assert!(validate_footer("   ", &ids()).is_err());
    }

    /// **The invariant.** Deleting a document strips its marker *with* the joining punctuation,
    /// on every arm of the rule ladder.
    #[test]
    fn a_removed_marker_takes_its_joining_punctuation_with_it() {
        // The first item of a list.
        assert_eq!(
            remove_footer_token(DEFAULT_FOOTER_TEXT, "terms"),
            "By clicking continue, you agree to our {privacy}."
        );
        // The last item.
        assert_eq!(
            remove_footer_token(DEFAULT_FOOTER_TEXT, "privacy"),
            "By clicking continue, you agree to our {terms}."
        );
        // A middle item of three.
        assert_eq!(
            remove_footer_token("Agree to {a}, {b} and {c}.", "b"),
            "Agree to {a} and {c}."
        );
        // A comma-separated item, and a marker on its own.
        assert_eq!(
            remove_footer_token("See {terms}, {privacy}.", "terms"),
            "See, {privacy}."
        );
        assert_eq!(remove_footer_token("See {terms}.", "terms"), "See.");
        assert_eq!(remove_footer_token("{terms}.", "terms"), ".");
        // A marker that is not there is left alone.
        assert_eq!(remove_footer_token("no markers", "terms"), "no markers");
    }

    /// Appending puts the marker before a closing full stop, and is idempotent.
    #[test]
    fn appending_goes_before_the_full_stop_and_is_idempotent() {
        assert_eq!(
            append_footer_token(DEFAULT_FOOTER_TEXT, "cookies"),
            "By clicking continue, you agree to our {terms} and {privacy}, {cookies}."
        );
        assert_eq!(
            append_footer_token("See {terms}", "cookies"),
            "See {terms} {cookies}"
        );
        assert_eq!(append_footer_token("", "terms"), "{terms}");
        // Already present: unchanged, so a second save does not add it twice.
        assert_eq!(
            append_footer_token(DEFAULT_FOOTER_TEXT, "terms"),
            DEFAULT_FOOTER_TEXT
        );
    }
}
