-- Trigram indexes for the conversation search's leading-wildcard LIKE.
--
-- The search statement filters with `lower(title) LIKE $2` or
-- `lower(content) LIKE $2` where `$2` starts and ends with `%`. Btree indexes
-- cannot serve that pattern; the expressions below must match the query text
-- exactly for Postgres to pick these GIN opclasses. `pg_trgm` is a trusted
-- extension in PostgreSQL 13+, but installing it still needs the privileges of
-- the migration role.

CREATE EXTENSION IF NOT EXISTS pg_trgm;

CREATE INDEX IF NOT EXISTS conversations_title_trgm_idx
    ON conversations USING GIN (lower(title) gin_trgm_ops);

CREATE INDEX IF NOT EXISTS conversation_messages_content_trgm_idx
    ON conversation_messages USING GIN (lower(content) gin_trgm_ops);
