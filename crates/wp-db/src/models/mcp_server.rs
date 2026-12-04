//! `mcp_servers`: a server this gateway exposes at `/mcp/<slug>`.
//!
//! `transport` is `stdio` (this process spawns `command` with `args`/`env`) or
//! `http` (it proxies to `url`). Spawning executes a **local process with the API's
//! privileges**, so only a command registered here is ever run and a command is
//! never accepted from a request path.
//!
//! ## `enabled` and `invocable` are separate decisions
//!
//! `enabled` makes the server reachable by external MCP clients at its slug — the
//! slug is the capability, the public endpoint has no auth. `invocable` is whether a
//! **model** may call this server's tools during a chat request, and it defaults to
//! false because for a stdio server it means a model's decision spawns a process.
//! Folding the two into one switch would make every registered server model-callable
//! the moment it was added.
//!
//! `status` is `NULL` for **never checked**, deliberately distinct from "checked and
//! failing", so the UI can show grey rather than claiming a server works when
//! nothing has tested it.

use chrono::NaiveDateTime;
use sqlx::FromRow;

use crate::types::JsonColumn;

/// One row of `mcp_servers`.
#[derive(Debug, Clone, FromRow)]
pub struct McpServerRow {
    /// Row id.
    pub id: String,
    /// Owner.
    pub user_id: String,
    /// Display name.
    pub name: String,
    /// URL-safe, globally unique; forms the `/mcp/<slug>` path. Possession of the
    /// slug is the capability on the public endpoint.
    pub slug: String,
    /// `stdio` or `http`.
    pub transport: String,
    /// stdio: the executable. Only ever a registered value.
    pub command: Option<String>,
    /// stdio: arguments.
    pub args: JsonColumn<Vec<String>>,
    /// stdio: environment overrides.
    pub env: JsonColumn<std::collections::BTreeMap<String, String>>,
    /// http: the upstream URL.
    pub url: Option<String>,
    /// Whether external clients may reach it.
    pub enabled: bool,
    /// Whether a model may call its tools. See the module doc.
    pub invocable: bool,
    /// `ok` / `error`, or `NULL` for never checked.
    pub status: Option<String>,
    /// The tool count when ok, the failure reason when not.
    pub status_message: Option<String>,
    /// Tools advertised on the last successful check.
    pub tool_count: Option<i32>,
    /// When the last check completed.
    pub last_checked_at: Option<NaiveDateTime>,
    /// Creation time, UTC.
    pub created_at: NaiveDateTime,
    /// Last write, UTC.
    pub updated_at: NaiveDateTime,
}

impl McpServerRow {
    /// Whether a model may call this server during a chat request.
    ///
    /// Both switches, because either alone is the wrong question: an enabled but
    /// non-invocable server is reachable by external clients and off-limits to the
    /// model, and a disabled invocable one must not be dialled at all.
    #[must_use]
    pub const fn model_callable(&self) -> bool {
        self.enabled && self.invocable
    }

    /// True when the health column has never been written.
    ///
    /// Distinct from a failing check, which is why this is not `status != Some("ok")`.
    #[must_use]
    pub const fn never_checked(&self) -> bool {
        self.status.is_none()
    }

    /// The tool name prefix models see: `mcp__<slug>__`.
    ///
    /// Double underscore because OpenAI's tool-name grammar is
    /// `^[a-zA-Z0-9_-]{1,64}$`, and slugs may not contain `__`, so parsing on the
    /// first `__` is unambiguous.
    #[must_use]
    pub fn tool_prefix(&self) -> String {
        format!("mcp__{}__", self.slug)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn server(enabled: bool, invocable: bool, status: Option<&str>) -> McpServerRow {
        McpServerRow {
            id: "m1".into(),
            user_id: "u1".into(),
            name: "Files".into(),
            slug: "files".into(),
            transport: "stdio".into(),
            command: Some("npx".into()),
            args: JsonColumn::absent(),
            env: JsonColumn::absent(),
            url: None,
            enabled,
            invocable,
            status: status.map(Into::into),
            status_message: None,
            tool_count: None,
            last_checked_at: None,
            created_at: crate::test_support::epoch(),
            updated_at: crate::test_support::epoch(),
        }
    }

    /// Registration must not make a server model-callable: `invocable` is the
    /// opt-in, and it defaults to false.
    #[test]
    fn registration_alone_does_not_make_a_server_model_callable() {
        assert!(!server(true, false, None).model_callable());
        assert!(server(true, true, None).model_callable());
        assert!(!server(false, true, None).model_callable());
    }

    /// Never-checked must be distinguishable from checked-and-failing.
    #[test]
    fn a_null_status_means_never_checked() {
        assert!(server(true, false, None).never_checked());
        assert!(!server(true, false, Some("error")).never_checked());
        assert!(!server(true, false, Some("ok")).never_checked());
    }

    /// The namespace is the slug, in the grammar models accept.
    #[test]
    fn tool_names_are_namespaced_by_slug() {
        assert_eq!(server(true, true, None).tool_prefix(), "mcp__files__");
    }
}
