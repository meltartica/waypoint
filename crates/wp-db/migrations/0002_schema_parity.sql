-- Waypoint — the schema `prisma db push` built, for a database 0001 created.
--
-- 0001 was written from a 30-model Prisma schema and the schema moved on: six tables and
-- nine columns exist only in that later schema, and the code this crate ships reads them.
-- `SELECT "cacheRead"` fails with `column cacheRead does not exist`, `skills."usedCount"`
-- backs the skill catalogue, and `conversation_runs` is what a chat turn writes while it
-- streams. A database created by 0001 alone cannot serve a single chat turn.
--
-- This file is the missing half and nothing else:
--
--   - **Additive only.** No `DROP TABLE`, no `DROP COLUMN`, no `DELETE`. It runs against two
--     shapes, the live Prisma database and a database 0001 created, and it must be a no-op
--     on the first without destroying either.
--   - **Idempotent.** Every statement carries `IF NOT EXISTS`; constraints are guarded by
--     `pg_constraint`, because Postgres has no `ADD CONSTRAINT IF NOT EXISTS`. This matters
--     beyond retries: switching the schema owner back to Prisma (`db push`) drops
--     `_sqlx_migrations`, and the next start re-runs this file from the top.
--   - **One exception, and it is an index, not data.** `disabled_models_provider_model_key`
--     is 0001's two-column unique. With `scope` in place one model must be able to hold an
--     `all` row and a `chat` row at the same time, so that index forbids a supported state.
--
-- 0001's `cache_read`/`cache_write`, `skills.used_count` and `request_bodies` stay: this file
-- may not drop them, and nothing reads them once the camelCase columns exist.

ALTER TABLE "accounts"
    ADD COLUMN IF NOT EXISTS "client_profile" TEXT,
    ADD COLUMN IF NOT EXISTS "model_checks" JSONB;

ALTER TABLE "conversations" ADD COLUMN IF NOT EXISTS "archived_at" TIMESTAMP(3);

ALTER TABLE "disabled_models" ADD COLUMN IF NOT EXISTS "scope" TEXT NOT NULL DEFAULT 'all';

ALTER TABLE "model_prices"
    ADD COLUMN IF NOT EXISTS "cacheRead" DOUBLE PRECISION NOT NULL DEFAULT 0,
    ADD COLUMN IF NOT EXISTS "cacheWrite" DOUBLE PRECISION NOT NULL DEFAULT 0;

ALTER TABLE "user_personalization"
    ADD COLUMN IF NOT EXISTS "auto_capture" BOOLEAN NOT NULL DEFAULT false;

DROP INDEX IF EXISTS "disabled_models_provider_model_key";
CREATE UNIQUE INDEX IF NOT EXISTS "disabled_models_provider_model_scope_key"
    ON "disabled_models"("provider", "model", "scope");

CREATE TABLE IF NOT EXISTS catalog_providers (
    id TEXT NOT NULL,
    name TEXT NOT NULL,
    api TEXT,
    doc TEXT,
    npm TEXT,
    env JSONB,
    synced_at TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (id)
);

CREATE TABLE IF NOT EXISTS codex_sign_ins (
    id TEXT NOT NULL,
    state TEXT NOT NULL,
    user_id TEXT NOT NULL,
    verifier TEXT NOT NULL,
    redirect_uri TEXT NOT NULL,
    started_ms BIGINT NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending',
    code TEXT,
    error TEXT,
    completed_ms BIGINT,
    PRIMARY KEY (id)
);

CREATE TABLE IF NOT EXISTS conversation_runs (
    id TEXT NOT NULL,
    conversation_id TEXT NOT NULL,
    user_id TEXT NOT NULL,
    message_id TEXT NOT NULL,
    status TEXT NOT NULL,
    error TEXT,
    provider TEXT,
    model TEXT,
    created_at TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP(3) NOT NULL,
    finished_at TIMESTAMP(3),
    heartbeat_at TIMESTAMP(3),
    replica_id TEXT,
    PRIMARY KEY (id),
    CONSTRAINT conversation_runs_conversation_id_fkey
        FOREIGN KEY (conversation_id) REFERENCES conversations(id)
        ON UPDATE CASCADE ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS notifications (
    id TEXT NOT NULL,
    user_id TEXT NOT NULL,
    level TEXT NOT NULL DEFAULT 'info',
    message TEXT NOT NULL,
    source TEXT,
    count INTEGER NOT NULL DEFAULT 1,
    read_at TIMESTAMP(3),
    created_at TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (id),
    CONSTRAINT notifications_user_id_fkey
        FOREIGN KEY (user_id) REFERENCES users(id)
        ON UPDATE CASCADE ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS plugins (
    id TEXT NOT NULL,
    user_id TEXT NOT NULL,
    name TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    version TEXT NOT NULL DEFAULT '1.0.0',
    slug TEXT NOT NULL,
    manifest TEXT NOT NULL,
    visibility TEXT NOT NULL DEFAULT 'private',
    skill_count INTEGER NOT NULL DEFAULT 0,
    install_count INTEGER NOT NULL DEFAULT 0,
    created_at TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP(3) NOT NULL,
    source TEXT,
    has_theme BOOLEAN NOT NULL DEFAULT false,
    PRIMARY KEY (id),
    CONSTRAINT plugins_user_id_fkey
        FOREIGN KEY (user_id) REFERENCES users(id)
        ON UPDATE CASCADE ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS provider_logos (
    provider TEXT NOT NULL,
    svg TEXT NOT NULL,
    fetched_at TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (provider)
);

CREATE UNIQUE INDEX IF NOT EXISTS codex_sign_ins_state_key
    ON codex_sign_ins(state);
CREATE INDEX IF NOT EXISTS codex_sign_ins_user_id_started_ms_idx
    ON codex_sign_ins(user_id, started_ms);
CREATE INDEX IF NOT EXISTS conversation_runs_conversation_id_status_idx
    ON conversation_runs(conversation_id, status);
CREATE INDEX IF NOT EXISTS conversations_user_id_archived_at_idx
    ON conversations(user_id, archived_at);
CREATE INDEX IF NOT EXISTS notifications_user_id_created_at_idx
    ON notifications(user_id, created_at);
CREATE UNIQUE INDEX IF NOT EXISTS plugins_user_id_slug_key
    ON plugins(user_id, slug);
CREATE INDEX IF NOT EXISTS plugins_user_id_source_idx
    ON plugins(user_id, source);
CREATE INDEX IF NOT EXISTS plugins_user_id_updated_at_idx
    ON plugins(user_id, updated_at);
CREATE INDEX IF NOT EXISTS plugins_visibility_updated_at_idx
    ON plugins(visibility, updated_at);

-- `plugin_id` is added here rather than above because its foreign key needs `plugins`, which
-- this same file may be creating. `ADD CONSTRAINT` has no `IF NOT EXISTS`, so the guard is a
-- catalogue lookup; the live database already has it.
ALTER TABLE "skills" ADD COLUMN IF NOT EXISTS "plugin_id" TEXT;
ALTER TABLE "skills" ADD COLUMN IF NOT EXISTS "usedCount" INTEGER NOT NULL DEFAULT 0;
CREATE INDEX IF NOT EXISTS skills_user_id_plugin_id_idx
    ON skills(user_id, plugin_id);

DO $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'skills_plugin_id_fkey') THEN
        ALTER TABLE "skills" ADD CONSTRAINT "skills_plugin_id_fkey"
            FOREIGN KEY ("plugin_id") REFERENCES "plugins"(id)
            ON UPDATE CASCADE ON DELETE CASCADE;
    END IF;
END
$$;
