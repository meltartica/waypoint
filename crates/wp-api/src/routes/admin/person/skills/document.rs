//! The `SKILL.md` document format: the slug and the front matter.
//!
//! Split from `skills/mod.rs` because it is a **format**, not a route: the slug is what
//! `/skill <slug>` names and what the unique index is on, and the front matter is where the
//! standard puts a skill's name and description. Both are pure, so both are tested without a
//! database — which is the only way a parser gets tests at all in a suite that never connects.
//!
//! ## Why not a YAML library
//!
//! The reader takes the leading `---` block only, `key: value` pairs, and one layer of matching
//! quotes. A YAML dependency would bring a parser differential to read two fields that are
//! single-line in practice — and a document that parses differently in two agents is worse than
//! one that parses shallowly the same way everywhere.

/// The longest slug a skill may have: it is a URL segment and a slash-command argument.
pub(crate) const MAX_SLUG: usize = 80;

/// A slug derived from a display name: lowercase, dashes, nothing else.
///
/// Used when the caller sends a name but no slug. Collapsing runs of punctuation into one dash
/// is what stops "Commit Helper!" from becoming `commit-helper-`.
pub(crate) fn slugify(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len());
    let mut dash = false;
    for ch in raw.chars().flat_map(char::to_lowercase) {
        if ch.is_ascii_alphanumeric() {
            out.push(ch);
            dash = false;
        } else if !dash && !out.is_empty() {
            out.push('-');
            dash = true;
        }
        if out.chars().count() >= MAX_SLUG {
            break;
        }
    }
    let trimmed = out.trim_matches('-').to_owned();
    if trimmed.is_empty() {
        "skill".to_owned()
    } else {
        trimmed
    }
}

/// A slug the caller typed: lowercase letters, digits and dashes, starting with one of the
/// first two. Refused rather than silently rewritten, because the slug is what `/skill` names
/// and a rewrite would make the documented invocation wrong.
pub(crate) fn slug_is_usable(raw: &str) -> bool {
    let mut chars = raw.chars();
    let first_ok = chars
        .next()
        .is_some_and(|ch| ch.is_ascii_lowercase() || ch.is_ascii_digit());
    first_ok
        && raw.chars().count() <= MAX_SLUG
        && raw
            .chars()
            .all(|ch| ch.is_ascii_lowercase() || ch.is_ascii_digit() || ch == '-')
}

/// The shallow front-matter reader: `(name, description)`.
///
/// Reads the leading `---` block only, so a `name:` inside the markdown body is prose rather
/// than metadata — the failure mode of a regex that scans the whole document.
pub(crate) fn front_matter(content: &str) -> (Option<String>, Option<String>) {
    let text = content.trim_start_matches('\u{feff}');
    let Some(rest) = text.strip_prefix("---") else {
        return (None, None);
    };
    let Some(end) = rest.find("\n---") else {
        return (None, None);
    };
    let mut name = None;
    let mut description = None;
    for line in rest[..end].lines() {
        let Some((key, value)) = line.split_once(':') else {
            continue;
        };
        let value = value.trim();
        let value = match value
            .strip_prefix('"')
            .and_then(|inner| inner.strip_suffix('"'))
            .or_else(|| value.strip_prefix('\'').and_then(|inner| inner.strip_suffix('\'')))
        {
            Some(unquoted) => unquoted,
            None => value,
        };
        if value.is_empty() {
            continue;
        }
        match key.trim().to_ascii_lowercase().as_str() {
            "name" => name = Some(value.to_owned()),
            "description" => description = Some(value.to_owned()),
            _ => {}
        }
    }
    (name, description)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The slug is what `/skill` names, so it is checked rather than repaired.
    #[test]
    fn a_slug_is_lowercase_digits_and_dashes() {
        assert_eq!(slugify("Commit Helper!"), "commit-helper");
        assert_eq!(slugify("  "), "skill");
        assert_eq!(slugify("a_b"), "a-b", "underscores are not part of a slug");
        assert!(slug_is_usable("commit-helper-2"));
        assert!(!slug_is_usable("-leading"));
        assert!(!slug_is_usable("Upper"));
        assert!(!slug_is_usable("has space"));
        assert!(!slug_is_usable(&"a".repeat(MAX_SLUG + 1)));
    }

    /// The document is the source of truth for a name and a description, and the reader takes
    /// the leading block only — a `name:` inside the markdown body is prose, not metadata.
    #[test]
    fn the_front_matter_carries_the_name_and_description() {
        let (name, description) = front_matter(
            "---\nname: \"Commit helper\"\ndescription: Writes commit messages\n---\n\n# Body\nname: not me",
        );
        assert_eq!(name.as_deref(), Some("Commit helper"));
        assert_eq!(description.as_deref(), Some("Writes commit messages"));
        assert_eq!(front_matter("no front matter"), (None, None));
        assert_eq!(front_matter("---\nunterminated: yes"), (None, None));
        // A quoted value keeps its inner punctuation and loses one layer of quotes.
        assert_eq!(
            front_matter("---\nname: 'a: b'\n---\n").0.as_deref(),
            Some("a: b")
        );
    }
}
