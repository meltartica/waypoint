//! Tool names: `mcp__<slug>__<tool>`, and why the separator is a double
//! underscore.
//!
//! Tools from different servers share **one flat namespace** in a chat request, so
//! names must be prefixed or two servers both exposing `read_file` would collide
//! and the model would have no way to say which one it meant.
//!
//! The separator has to survive four providers' name grammars, and OpenAI is the
//! strictest: `^[a-zA-Z0-9_-]{1,64}$`. A colon or a slash is rejected outright, so
//! a double underscore is the available punctuation — and it is also what makes
//! the split unambiguous, because a slug may not contain `__`.
//!
//! ## The slug rule, in two places on purpose
//!
//! The dashboard's create schema accepts only `[a-z0-9-]` — no underscores at all.
//! That is the *write* rule. This module's [`valid_slug`] is the *read* rule and
//! it permits a single underscore, because a row can predate the schema or be
//! edited in SQL, and a parser that silently failed on such a slug would make an
//! existing server's tools uncallable with no error anywhere. What both spellings
//! agree on is the part the parser depends on: **no `__`**, so the first `__`
//! after the prefix is the boundary.

/// Every gateway-issued tool name starts here.
pub const MCP_TOOL_PREFIX: &str = "mcp__";

/// The separator between the slug and the tool name.
pub const MCP_TOOL_SEPARATOR: &str = "__";

/// OpenAI's tool-name limit, which is the tightest of the four surfaces.
pub const MAX_TOOL_NAME_CHARS: usize = 64;

/// The slug limit from the dashboard's create schema.
pub const MAX_SLUG_CHARS: usize = 64;

/// Build the model-visible name for a tool on a given server.
pub fn tool_name(slug: &str, tool: &str) -> String {
    format!("{MCP_TOOL_PREFIX}{slug}{MCP_TOOL_SEPARATOR}{tool}")
}

/// The prefix a server's tools share, for display and for routing.
pub fn tool_prefix(slug: &str) -> String {
    format!("{MCP_TOOL_PREFIX}{slug}{MCP_TOOL_SEPARATOR}")
}

/// Split a model-visible name back into `(slug, tool)`.
///
/// Returns `None` for anything this gateway did not issue, which is exactly how
/// the agent loop tells its own tools apart from tools the caller supplied. The
/// split is on the **first** separator, so a tool name may itself contain
/// underscores: `mcp__files__read_file` is `("files", "read_file")` and not
/// `("files__read", "file")`.
pub fn parse_tool_name(name: &str) -> Option<(&str, &str)> {
    let rest = name.strip_prefix(MCP_TOOL_PREFIX)?;
    let (slug, tool) = rest.split_once(MCP_TOOL_SEPARATOR)?;
    if slug.is_empty() || tool.is_empty() {
        return None;
    }
    Some((slug, tool))
}

/// True when the name satisfies `^[a-zA-Z0-9_-]{1,64}$`.
///
/// A name that fails this is rejected by a provider with a validation error that
/// names the whole request, so a server whose tool names are too long or contain
/// punctuation is better detected here, where the failure can name the server.
pub fn fits_model_grammar(name: &str) -> bool {
    let chars = name.chars().count();
    (1..=MAX_TOOL_NAME_CHARS).contains(&chars)
        && name
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-')
}

/// True when `raw` can be a slug: short, non-empty, and containing no `__`.
pub fn valid_slug(raw: &str) -> bool {
    let chars = raw.chars().count();
    if chars == 0 || chars > MAX_SLUG_CHARS {
        return false;
    }
    if raw.contains(MCP_TOOL_SEPARATOR) {
        return false;
    }
    raw.chars()
        .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-' || c == '_')
}

#[cfg(test)]
mod tests {
    use super::*;

    /// **The invariant.** One underscore in the slug and underscores inside the
    /// tool name must both survive a round trip, or a server called `my_files`
    /// exposing `read_file` becomes uncallable with no error to point at.
    #[test]
    fn a_slug_with_one_underscore_and_a_tool_with_underscores_round_trip() {
        let name = tool_name("my_files", "read_file");
        assert_eq!(name, "mcp__my_files__read_file");
        assert_eq!(parse_tool_name(&name), Some(("my_files", "read_file")));
        // The split is on the FIRST separator: `files__read` is not a slug.
        assert_ne!(parse_tool_name(&name), Some(("my_files__read", "file")));
    }

    /// A name that is not this gateway's is `None`, which is how a client-supplied
    /// tool is told apart from a gateway one.
    #[test]
    fn a_name_from_the_client_is_not_a_gateway_tool() {
        assert_eq!(parse_tool_name("web_search"), None);
        assert_eq!(parse_tool_name("mcp__"), None);
        assert_eq!(parse_tool_name("mcp__files"), None);
        assert_eq!(parse_tool_name("mcp____tool"), None);
        assert_eq!(parse_tool_name("mcp__files__"), None);
    }

    /// A slug may not contain the separator, or the split stops being
    /// unambiguous — and the model-visible name stays inside OpenAI's grammar.
    #[test]
    fn a_slug_cannot_contain_the_separator_and_names_stay_in_grammar() {
        assert!(valid_slug("files"));
        assert!(valid_slug("my_files"));
        assert!(!valid_slug("my__files"));
        assert!(!valid_slug("Files"));
        assert!(!valid_slug("has space"));
        assert!(!valid_slug(&"a".repeat(MAX_SLUG_CHARS + 1)));
        assert!(fits_model_grammar(&tool_name("files", "read_file")));
        assert!(!fits_model_grammar(&tool_name("files", &"x".repeat(64))));
        assert!(!fits_model_grammar("has space"));
    }
}
