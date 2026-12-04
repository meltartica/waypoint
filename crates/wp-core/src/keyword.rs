//! Whole-word matching, shared by the two things that match a message against
//! text a person wrote: knowledge keywords and quick-answer triggers.
//!
//! Ported from `apps/api/src/services/keyword-match.ts`.
//!
//! ## The bug this shape exists to fix
//!
//! The first version tested `includes(" " + term + " ")` on a space-padded,
//! lowercased copy of the message. That is genuinely whole-word, and in practice
//! too literal: a keyword of `deploy` did not match a question about "deploys", so
//! the entry the person had written went unused exactly when it was needed and the
//! model answered from nothing. The same applied to `release`, `ship`, `test`,
//! `meeting` — the plurals and gerunds of ordinary nouns.
//!
//! So a term now matches its own inflections: a word that **starts with the term
//! and continues with at most [`MAX_TAIL_CHARS`] letters**. The floor of
//! [`MIN_PREFIX_CHARS`] is what keeps that from being fuzzy matching — `art` does
//! not match `article`, because a term shorter than four characters is allowed no
//! tail at all. A term containing a space is matched as an exact phrase, since
//! inflecting a phrase has no meaning.
//!
//! Matching stays case-insensitive, literal and unweighted: **a wrong canned answer
//! is worse than no answer**, which is why nothing here scores or approximates.
//!
//! ## Why no regex crate
//!
//! The TS used a `RegExp` with Unicode property classes. The equivalent in Rust
//! needs the `regex` crate for `\p{L}`/`\p{N}`; the scan below uses
//! `char::is_alphabetic` / `char::is_alphanumeric`, which are the same Unicode
//! categories, and keeps a dependency (and its build cost) out of the shared
//! plumbing crate for twenty lines of logic.

/// Terms shorter than this must match exactly; at or above it, inflections do.
pub const MIN_PREFIX_CHARS: usize = 4;

/// Letters a term may absorb as an inflection (`deploy` → `deploys`, `deploying`).
pub const MAX_TAIL_CHARS: usize = 4;

/// Lowercase and collapse whitespace, without adding anything.
///
/// Callers used to pad the string with spaces before an exact-substring test; the
/// boundary check here anchors on word edges itself, so padding is no longer part
/// of the contract.
pub fn normalize_for_match(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut space_pending = false;
    for character in text.trim().chars() {
        if character.is_whitespace() {
            space_pending = true;
            continue;
        }
        if space_pending && !out.is_empty() {
            out.push(' ');
        }
        space_pending = false;
        out.extend(character.to_lowercase());
    }
    out
}

/// A character that continues a word: `[\p{L}\p{N}]` in the TS pattern.
fn is_word_char(character: char) -> bool {
    character.is_alphanumeric()
}

/// True when `normalized` (see [`normalize_for_match`]) contains `term` as a word,
/// allowing a simple inflection when the term is long enough to be unambiguous.
pub fn matches_term(normalized: &str, term: &str) -> bool {
    let needle: Vec<char> = normalize_for_match(term).chars().collect();
    if needle.is_empty() {
        return false;
    }
    let hay: Vec<char> = normalized.chars().collect();
    if needle.len() > hay.len() {
        return false;
    }
    let tail_allowance = if needle.len() >= MIN_PREFIX_CHARS {
        MAX_TAIL_CHARS
    } else {
        0
    };
    for start in 0..=(hay.len() - needle.len()) {
        // The left boundary: a match may not begin inside a longer word.
        if start > 0 && is_word_char(hay[start - 1]) {
            continue;
        }
        if hay[start..start + needle.len()] != needle[..] {
            continue;
        }
        // The tail is letters only, matching `[\p{L}]{0,MAX_TAIL_CHARS}`: a digit
        // after the term ends the allowance, so `deploy2` is not `deploy`.
        let mut end = start + needle.len();
        let tail_limit = end + tail_allowance;
        while end < tail_limit && end < hay.len() && hay[end].is_alphabetic() {
            end += 1;
        }
        // The right boundary: a match may not end inside a longer word.
        if end == hay.len() || !is_word_char(hay[end]) {
            return true;
        }
    }
    false
}

/// [`matches_term`] with the normalization applied, which is how every caller
/// uses it: `matches(message, trigger)`.
pub fn matches(message: &str, term: &str) -> bool {
    matches_term(&normalize_for_match(message), term)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// **The invariant, forward direction.** A four-character term matches its own
    /// inflections. This is the regression that started the TS file: a keyword of
    /// `deploy` did not match "deploys", so the entry the person wrote went unused
    /// and the model answered from nothing.
    #[test]
    fn a_four_char_term_matches_its_plural_and_gerund() {
        assert!(matches("which day do we deploys", "deploy"));
        assert!(matches("nothing ships on Friday", "ship"));
        assert!(matches("two releases a week", "release"));
        assert!(matches("testing the build", "test"));
        assert!(matches("the deployment is done", "deploy"));
    }

    /// **The invariant, the other direction.** A term below four characters is
    /// exact-match only, or a short stem becomes most of a word: `art` must not
    /// match "article", and `plo` must not match "deployment".
    #[test]
    fn a_short_term_matches_exactly_and_cannot_over_reach() {
        assert!(matches("the art of it", "art"));
        assert!(!matches("read the article", "art"));
        assert!(matches("run it again", "run"));
        assert!(!matches("the deployment", "plo"));
        assert!(!matches("a redeploy", "deploy"));
    }

    /// Matching is case-folded and whitespace-insensitive in both directions, so a
    /// keyword typed with a capital or two spaces still fires.
    #[test]
    fn matching_ignores_case_and_collapses_whitespace() {
        assert!(matches("DEPLOY on Tuesday", "Deploy"));
        assert!(matches("daily   standup notes", "Daily Standup"));
        assert_eq!(normalize_for_match("  Daily   Standup \n"), "daily standup");
        // Punctuation is a boundary, not part of the word.
        assert!(matches("(deploy)", "deploy"));
        assert!(matches("what about deploy?", "deploy"));
    }

    /// A phrase matches literally and does not inflect: adding a tail to a phrase
    /// has no meaning, and the exactness is what keeps a multi-word trigger from
    /// firing on half of itself.
    #[test]
    fn a_phrase_matches_literally_and_never_inflects() {
        assert!(matches("daily standup notes please", "daily standup"));
        assert!(!matches("a daily stand-up", "daily standup"));
        // A sub-phrase of the phrase does not match the phrase.
        assert!(!matches("daily notes", "daily standup"));
    }

    /// A blank term never matches: an empty trigger written into a row must not
    /// fire on every message, which would inject that row into every prompt.
    #[test]
    fn an_empty_term_never_matches() {
        assert!(!matches("anything", ""));
        assert!(!matches("anything", "   "));
        assert!(!matches("", "deploy"));
    }

    /// Unicode letters continue a word, so a non-ASCII term is matched on its own
    /// boundaries rather than by byte position, and the inflection allowance works
    /// on characters rather than on bytes.
    #[test]
    fn non_ascii_text_is_matched_on_character_boundaries() {
        assert!(matches("un café noir", "café"));
        // Still one tail letter, same as `deploy` / `deploys`.
        assert!(matches("un cafés noir", "café"));
        // A different letter is a different word, not an inflection.
        assert!(!matches("un cafe noir", "café"));
        assert!(matches("настройка завершена", "настройка"));
    }
}
