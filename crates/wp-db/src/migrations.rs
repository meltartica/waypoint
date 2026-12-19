//! The DDL, as text, plus the invariants no other test can see.
//!
//! `migrations/0001_init.sql` is embedded with `include_str!` (a file read at compile
//! time, never a database), so the properties below are asserted against the **same
//! bytes** that ship. A migration that lost a table, lost an index, or unquoted a
//! camelCase column breaks a test here rather than a deployment later.
//!
//! Why these are text assertions: the compiler cannot see inside SQL, and the failures
//! they cover are invisible to a type checker by construction —
//!
//! - a missing table is a runtime `relation does not exist`;
//! - a missing index is a slow query and nothing else;
//! - an unquoted `"syncedAt"` is a `column synced_at does not exist` that names a
//!   column no version of the schema ever had;
//! - an added foreign key on `requests.gateway_key_id` silently deletes usage history
//!   when a key is removed.
//!
//! None of these need a database to detect. All of them need a test.

/// The init migration, verbatim.
pub const INIT_SQL: &str = include_str!("../migrations/0001_init.sql");

/// The additive half: what the database has and `0001` never created.
pub const PARITY_SQL: &str = include_str!("../migrations/0002_schema_parity.sql");

/// Trigram indexes for the leading-wildcard conversation search.
pub const TRGM_SQL: &str = include_str!("../migrations/0003_conversation_search_trgm.sql");

/// The 30 tables, in the order the migration creates them.
///
/// Kept as a list rather than a count so a rename cannot silently pass: `users` becoming
/// `user` would keep the count at 30 and break every query.
pub const TABLES: [&str; 30] = [
    "roles",
    "tenants",
    "users",
    "sessions",
    "user_settings",
    "accounts",
    "provider_configs",
    "gateway_keys",
    "requests",
    "request_bodies",
    "model_prices",
    "disabled_models",
    "conversation_folders",
    "conversations",
    "conversation_messages",
    "saved_prompts",
    "user_personalization",
    "memories",
    "quick_answers",
    "knowledge_entries",
    "skills",
    "mcp_servers",
    "webhooks",
    "scheduled_tasks",
    "audit_logs",
    "system_settings",
    "health_checks",
    "mcp_oauth_states",
    "oidc_states",
    "login_tickets",
];

#[cfg(test)]
mod tests {
    use super::*;

    /// The DDL with every run of whitespace collapsed to one space.
    ///
    /// Column alignment in the file is for humans; asserting on it would make a
    /// re-indent look like a schema change. The squashed form keeps the identifiers and
    /// their order, which is what the assertions are about.
    fn squashed() -> String {
        INIT_SQL.split_whitespace().collect::<Vec<_>>().join(" ")
    }

    /// One `CREATE TABLE` body, whitespace squashed, without the closing `);`.
    fn table_body(name: &str) -> String {
        let start = INIT_SQL
            .find(&format!("CREATE TABLE {name} ("))
            .unwrap_or_else(|| panic!("{name} must be created by the migration"));
        let rest = &INIT_SQL[start..];
        let end = rest.find("\n);").expect("every table statement must be terminated");
        rest[..end].split_whitespace().collect::<Vec<_>>().join(" ")
    }

    /// Every table in the schema is created exactly once, and nothing else is.
    #[test]
    fn the_ddl_creates_every_table_exactly_once() {
        assert_eq!(TABLES.len(), 30);
        assert_eq!(INIT_SQL.matches("CREATE TABLE ").count(), 30);
        for table in TABLES {
            assert_eq!(
                INIT_SQL.matches(&format!("CREATE TABLE {table} (")).count(),
                1,
                "{table} must be created exactly once"
            );
        }
    }

    /// 31 `@@index` declarations plus 17 unique constraints, each named after the
    /// columns it covers. A missing index is a slow query and no test failure at all,
    /// which is why the number is written down twice.
    #[test]
    fn the_ddl_carries_every_declared_index() {
        let unique = INIT_SQL.matches("CREATE UNIQUE INDEX ").count();
        let plain = INIT_SQL.matches("CREATE INDEX ").count();
        assert_eq!(unique, 17, "unique constraints from @unique/@@unique");
        assert_eq!(plain, 31, "@@index declarations");
        assert_eq!(unique + plain, 48);
    }

    /// Every index the schema names must exist, on the columns it names. This is the
    /// assertion that catches a dropped `@@index` even if the total happens to match.
    #[test]
    fn the_named_indexes_are_present_on_the_right_columns() {
        let ddl = squashed();
        for expected in [
            "ON sessions (user_id, created_at)",
            "ON conversations (user_id, updated_at DESC)",
            "ON conversations (folder_id)",
            "ON conversation_folders (user_id, position)",
            "ON accounts (provider, active)",
            "ON requests (user_id, \"timestamp\")",
            "ON requests (\"timestamp\")",
            "ON requests (provider, \"timestamp\")",
            "ON requests (gateway_key_id, \"timestamp\")",
            "ON audit_logs (at)",
            "ON audit_logs (target_type, target_id)",
            "ON audit_logs (actor_id)",
            "ON scheduled_tasks (enabled, next_run_at)",
            "ON knowledge_entries (scope, active)",
            "ON skills (visibility, active)",
        ] {
            assert!(ddl.contains(expected), "missing index: {expected}");
        }
    }

    /// Trap 8. Both columns must be quoted **everywhere** they appear in SQL, including
    /// in index definitions: an unquoted reference in an index is the same failure as an
    /// unquoted reference in a query.
    ///
    /// The rule is per line and skips comments, because an index *name* legitimately
    /// contains the word (`requests_timestamp_idx`) — what must never happen is a line
    /// that names the identifier without quoting it.
    #[test]
    fn the_two_camel_case_columns_are_quoted_everywhere() {
        fn assert_quoted_on_every_line(word: &str) {
            for line in INIT_SQL.lines() {
                let code = line.trim();
                if code.is_empty() || code.starts_with("--") {
                    continue;
                }
                if code.contains(word) {
                    assert!(
                        code.contains(&format!("\"{word}\"")),
                        "unquoted {word} in: {code}"
                    );
                }
            }
        }
        assert_quoted_on_every_line("syncedAt");
        assert_quoted_on_every_line("timestamp");

        // And the quoted spellings are the real declarations, not just mentions.
        assert!(table_body("model_prices").contains("\"syncedAt\" TIMESTAMP(3) NOT NULL"));
        assert!(table_body("requests").contains("\"timestamp\" TIMESTAMP(3) NOT NULL"));
        // Every requests index that touches the column quotes it.
        for name in [
            "requests_user_id_timestamp_idx",
            "requests_timestamp_idx",
            "requests_provider_timestamp_idx",
            "requests_gateway_key_id_timestamp_idx",
        ] {
            assert!(
                squashed().contains(&format!("CREATE INDEX {name} ON requests")),
                "missing index {name}"
            );
        }
        assert_eq!(squashed().matches("\"timestamp\")").count(), 4, "four indexes on the column");
    }

    /// Both camelCase columns are `NOT NULL`, as the schema says: a nullable `syncedAt`
    /// would let a price row exist with no snapshot time, and the skipped-models panel
    /// reads exactly that field.
    #[test]
    fn the_camel_case_columns_are_not_nullable() {
        let ddl = squashed();
        assert!(ddl.contains("\"syncedAt\" TIMESTAMP(3) NOT NULL"));
        assert!(ddl.contains("\"timestamp\" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP"));
    }

    /// `requests.gateway_key_id` is a **soft reference**. A foreign key here would make
    /// deleting a key delete the usage rows that mention it, rewriting history.
    #[test]
    fn the_usage_row_keeps_no_foreign_key_to_gateway_keys() {
        let requests = table_body("requests");
        assert!(requests.contains("gateway_key_id TEXT"), "the column must exist");
        assert!(!requests.contains("gateway_key_id_fkey"));
        assert!(!requests.contains("REFERENCES gateway_keys"));
        // The one FK it does have is the owner, which cascades with the user.
        assert!(requests.contains("REFERENCES users (id) ON DELETE CASCADE"));
    }

    /// A memory's `conversation_id` is the other soft reference: deleting a conversation
    /// must not delete what was learned in it.
    #[test]
    fn a_memory_keeps_no_foreign_key_to_its_conversation() {
        let memories = table_body("memories");
        assert!(memories.contains("conversation_id TEXT"));
        assert!(!memories.contains("REFERENCES conversations"));
        assert!(memories.contains("REFERENCES users (id)"));
    }

    /// A nullable JSON column must be plain `JSONB`, and the three columns that declare a
    /// JSON default must keep it. A `DEFAULT 'null'` would invent a third state.
    #[test]
    fn the_json_columns_keep_the_defaults_the_schema_declares() {
        let ddl = squashed();
        assert!(ddl.contains("allowed_models JSONB NOT NULL DEFAULT '\"all\"'::jsonb"));
        assert!(ddl.contains("allowed_connections JSONB NOT NULL DEFAULT '\"all\"'::jsonb"));
        assert!(ddl.contains("settings JSONB NOT NULL DEFAULT '{}'::jsonb"));
        assert!(!ddl.contains("DEFAULT 'null'"));
    }

    /// The cascades the schema declares are present, and the folder one is `SET NULL` so
    /// deleting a folder cannot destroy transcripts.
    #[test]
    fn the_declared_cascades_are_present() {
        let ddl = squashed();
        assert!(ddl.contains("REFERENCES requests (id) ON DELETE CASCADE"));
        assert!(ddl.contains("REFERENCES conversation_folders (id) ON DELETE SET NULL"));
        assert!(ddl.contains("REFERENCES tenants (id) ON DELETE SET NULL"));
        assert!(ddl.contains("REFERENCES users (id) ON DELETE SET NULL"));
    }

    /// No `id` and no `updated_at` has a database default: both were Prisma-client
    /// behaviour, and a default would hide a forgotten write instead of failing.
    #[test]
    fn no_id_or_updated_at_column_has_a_default() {
        for line in INIT_SQL.lines() {
            let line = line.trim();
            if line.starts_with("id ") || line.starts_with("updated_at ") {
                assert!(
                    !line.to_ascii_uppercase().contains("DEFAULT"),
                    "unexpected default: {line}"
                );
            }
        }
        let ddl = squashed();
        assert!(ddl.contains("created_at TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP"));
    }

    /// `0002` runs against a live database, so it must never destroy anything: it is the
    /// file that closes the gap, not the one that rewrites the shape. The single `DROP` it
    /// may carry is the two-column unique that forbids a model holding both an `all` and a
    /// `chat` row — an index, not data.
    #[test]
    fn the_parity_migration_is_additive_and_idempotent() {
        let sql: String = PARITY_SQL
            .lines()
            .filter(|line| !line.trim_start().starts_with("--"))
            .collect::<Vec<_>>()
            .join("\n");
        for forbidden in ["DROP TABLE", "DROP COLUMN", "DELETE FROM", "TRUNCATE"] {
            assert!(
                !sql.to_ascii_uppercase().contains(forbidden),
                "0002 must not carry {forbidden}"
            );
        }
        for statement in sql.match_indices("CREATE TABLE") {
            let rest = &sql[statement.0..];
            assert!(
                rest.starts_with("CREATE TABLE IF NOT EXISTS"),
                "every table is created idempotently"
            );
        }
        for table in [
            "catalog_providers",
            "codex_sign_ins",
            "conversation_runs",
            "notifications",
            "plugins",
            "provider_logos",
        ] {
            assert!(
                sql.contains(&format!("CREATE TABLE IF NOT EXISTS {table}")),
                "0002 is missing {table}"
            );
        }
        // The two camelCase columns and the skill counter are what the shipped queries
        // select; `cache_read`/`used_count` are 0001's names and are never read.
        for column in ["\"cacheRead\"", "\"cacheWrite\"", "\"usedCount\"", "\"scope\""] {
            assert!(sql.contains(&format!("ADD COLUMN IF NOT EXISTS {column}")), "{column}");
        }
    }

    /// Only a GIN trigram index on the query's exact expressions avoids a sequential scan.
    #[test]
    fn the_search_trigram_migration_is_idempotent_and_matches_the_query() {
        for expected in [
            "CREATE EXTENSION IF NOT EXISTS pg_trgm;",
            "CREATE INDEX IF NOT EXISTS conversations_title_trgm_idx",
            "ON conversations USING GIN (lower(title) gin_trgm_ops);",
            "CREATE INDEX IF NOT EXISTS conversation_messages_content_trgm_idx",
            "ON conversation_messages USING GIN (lower(content) gin_trgm_ops);",
        ] {
            assert!(TRGM_SQL.contains(expected), "0003 is missing: {expected}");
        }
        let sql = TRGM_SQL.to_ascii_uppercase();
        for forbidden in ["DROP ", "DELETE FROM", "TRUNCATE"] {
            assert!(!sql.contains(forbidden), "0003 must not carry {forbidden}");
        }
    }
}
