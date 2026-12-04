//! HTML and numbering helpers for search results.
//!
//! Kept apart from the two backends because both need them and neither owns them.
//!
//! ## Why strip HTML by hand
//!
//! Engines leave raw markup in titles and snippets (`<b>Rust</b>`, `&amp;`), and a
//! model reading `<b>` learns nothing. The TS used a chain of `replace` calls with
//! regular expressions; the port scans once, which also means a `<` inside an entity
//! (`&lt;`) cannot confuse the tag state, and there is no regex dependency here for
//! fifteen lines of logic.
//!
//! Whitespace is collapsed **after** the tags are gone, because a tag is often the
//! only separator between two words and removing it first would join them.

use crate::search::SearchResult;
use crate::search::SearchResponse;

/// Everything the gateway decode table covers, in one place.
const ENTITIES: [(&str, char); 7] = [
    ("&amp;", '&'),
    ("&lt;", '<'),
    ("&gt;", '>'),
    ("&quot;", '"'),
    ("&#x27;", '\''),
    ("&#39;", '\''),
    ("&nbsp;", ' '),
];

/// Remove markup, decode the entities engines actually emit, and collapse whitespace.
pub fn clean(text: &str) -> String {
    let mut stripped = String::with_capacity(text.len());
    let mut in_tag = false;
    for character in text.chars() {
        match character {
            '<' => in_tag = true,
            '>' => in_tag = false,
            _ if !in_tag => stripped.push(character),
            _ => {}
        }
    }
    let decoded = ENTITIES
        .iter()
        .fold(stripped, |acc, (entity, replacement)| {
            acc.replace(entity, &replacement.to_string())
        });
    collapse_whitespace(&decoded)
}

/// Trim and collapse every run of whitespace to one space.
fn collapse_whitespace(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut pending = false;
    for character in text.trim().chars() {
        if character.is_whitespace() {
            pending = true;
            continue;
        }
        if pending && !out.is_empty() {
            out.push(' ');
        }
        pending = false;
        out.push(character);
    }
    out
}

/// The numbered block the model reads: `[n] title`, then the URL, then the snippet.
///
/// The number is the citation handle, so it is stable for the life of one tool result
/// and there is exactly one per result — a repeated number would make two sources
/// indistinguishable in the model's prose.
pub fn numbered_results(results: &[SearchResult]) -> String {
    results
        .iter()
        .enumerate()
        .map(|(index, result)| {
            format!(
                "[{}] {}\n{}\n{}",
                index + 1,
                result.title,
                result.url,
                result.snippet
            )
        })
        .collect::<Vec<_>>()
        .join("\n\n")
}

/// A title that is empty after cleaning falls back to the URL, which is always
/// present and always differentiating.
pub fn title_or_url(title: &str, url: &str) -> String {
    let cleaned = clean(title);
    if cleaned.is_empty() {
        url.to_owned()
    } else {
        cleaned
    }
}

/// Render a search as the tool text the model reads.
///
/// Numbered and source-labelled so the model can cite `[1]`, `[2]` rather than paraphrasing
/// unattributed text, and the instruction to cite is explicit — a model handed raw snippets tends to
/// blend them into its own voice, which makes a search-backed answer indistinguishable from a
/// hallucinated one.
pub fn results_to_tool_text(response: &SearchResponse) -> String {
    if response.results.is_empty() {
        return response
            .note
            .clone()
            .unwrap_or_else(|| format!("No results for \"{}\".", response.query));
    }
    format!(
        "Search results for \"{}\" (via {}):\n\n{}\n\nCite the sources you use as [1], [2] and so on. If these do not answer the question, say so rather than guessing.",
        response.query,
        response.backend.as_str(),
        numbered_results(&response.results)
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Markup is removed and the entities engines emit are decoded, without joining
    /// the words a tag separated.
    #[test]
    fn markup_is_stripped_and_entities_decoded() {
        assert_eq!(clean("<b>Rust</b> &amp; C++"), "Rust & C++");
        assert_eq!(clean("a<br>b"), "ab");
        assert_eq!(clean("it&#x27;s &quot;fine&quot;"), "it's \"fine\"");
        assert_eq!(clean("  lots   of\tspace \n"), "lots of space");
        // An entity that spells a `<` does not open a tag state.
        assert_eq!(clean("1 &lt; 2"), "1 < 2");
        assert_eq!(clean(""), "");
    }

    /// Results are numbered from one, in order, and an empty title falls back to the URL.
    #[test]
    fn results_are_numbered_from_one_in_order() {
        let results = vec![
            SearchResult {
                title: "First".into(),
                url: "https://a.test".into(),
                snippet: "one".into(),
                published_at: None,
            },
            SearchResult {
                title: String::new(),
                url: "https://b.test".into(),
                snippet: "two".into(),
                published_at: None,
            },
        ];
        let text = numbered_results(&results);
        assert!(text.starts_with("[1] First\nhttps://a.test\none"));
        assert!(text.contains("[2] \nhttps://b.test"));
        assert_eq!(title_or_url("", "https://b.test"), "https://b.test");
        assert_eq!(title_or_url("<i>Hi</i>", "https://b.test"), "Hi");
    }
}
