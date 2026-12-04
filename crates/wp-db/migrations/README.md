# Migrations: what replaced `prisma db push`

## The workflow is gone, and it is not coming back

The TypeScript backend never had a migration history. `bun run db:push` diffs
`prisma/schema.prisma` against a live database and applies whatever it finds;
`bun run db:migrate` only ever produced *draft* SQL for a human to look at. Both
need the Prisma CLI, the Prisma engines (native binaries) and a reachable
database — three things a Rust binary must not depend on at boot, and three
things `cargo test` must not need (this repo's rule: tests need no DB, network,
credential or Docker).

So the schema has **one forward-only migration**, checked in, applied by
`sqlx::migrate!`:

| Before | Now |
|---|---|
| `bunx prisma db push` | `wp_db::pool::migrate(&pool)` |
| schema diffed against the live DB | `migrations/0001_init.sql`, embedded at compile time |
| `bunx prisma generate` | nothing: the row types are hand-written in `src/models/` |
| `_prisma_migrations` | `_sqlx_migrations` |

`pool::MIGRATOR` embeds the directory at **compile time** (it reads files, never a
database), so a container image cannot ship without its schema. `pool::migrate`
runs it; only one startup path may call it, after `WAYPOINT_ROLE` says this replica
is an `api` or `all` replica — a `worker` replica racing the `api` through the same
DDL is how a deployment deadlocks against its own lock table.

## `prisma/schema.prisma` is still the source of truth

`0001_init.sql` is a **projection** of the schema, written by hand once. It is not
a second design. When the schema changes:

1. edit `prisma/schema.prisma` (it stays authoritative; nothing in this crate may
   declare a column the schema does not have);
2. add a **new** migration file — never edit `0001_init.sql` after it has been
   applied anywhere, because sqlx records a checksum and a changed file is a hard
   failure on the next boot;
3. update the row struct in `src/models/`;
4. update the counts in `src/lib.rs` (`TABLE_COUNT`, `INDEX_COUNT`) and the
   assertions in `src/migrations.rs`.

The easy way to produce the SQL for step 2, if Prisma is still installed in the
Node workspace:

```sh
bunx prisma migrate diff --from-schema-datasource prisma/schema.prisma \
  --to-schema-datamodel prisma/schema.prisma --script
```

The identifiers in this migration follow Prisma's own naming
(`<table>_<cols>_idx`, `<table>_<cols>_key`, `<table>_<col>_fkey`) precisely so
that output diffs readably against this file instead of looking like a rewrite.

## Four things that look like omissions and are not

1. **No `id` column has a database default.** `@default(cuid())` was minted by
   Prisma *Client*, in JavaScript, not by Postgres. Ids are now minted in Rust
   (`uuid` v4) by the writer that inserts the row. A missing default makes a
   forgotten id fail at insert time, which is better than writing a row the
   application cannot address.
2. **No `updated_at` column has a database default.** `@updatedAt` was also
   client-side, rewritten on every update. A `DEFAULT now()` would make a forgotten
   `updated_at` correct once and silently stale on every later write; without one,
   the first forgotten write fails loudly. `created_at` keeps its
   `DEFAULT CURRENT_TIMESTAMP`, which is what the schema declares.
3. **`model_prices."syncedAt"` and `requests."timestamp"` are quoted and stay
   camelCase.** They are the two columns the schema names without `@map`
   (AGENTS.md §11 trap 8). Postgres folds an unquoted identifier to lower case, so
   an unquoted `syncedAt` is looked up as `syncedat` and the error names
   `synced_at` — a column that exists in no version of this schema. Every
   `CREATE INDEX` above that touches `"timestamp"` quotes it, and
   `src/models/price.rs` exposes the quoted spelling as a constant.
4. **`requests.gateway_key_id` has no foreign key.** It is a soft reference so that
   deleting a key does not rewrite history; `gateway_key_prefix` stays on the row
   for the same reason. `src/migrations.rs` asserts that no constraint mentions the
   column, because adding one would delete usage rows on a key cleanup and no test
   would notice.

## Indexes are part of correctness here

50 `CREATE INDEX` statements: the schema's 33 `@@index` declarations plus its 17
unique constraints. They are written out individually rather than trusted to a
generator, and counted in a test, because a missing index is not a test failure —
it is a query that gets slower for three months and then pages someone.

Two of them are load-bearing for a documented invariant rather than for speed:

- `scheduled_tasks_enabled_next_run_at_idx` is the sweep's predicate
  (`enabled AND next_run_at <= now`). Without it every 60-second tick scans the
  table.
- `requests_timestamp_idx` exists because the dashboard's time-range scans filter
  on `timestamp` **alone**, which the composite `(user_id, timestamp)` cannot
  serve: its leading column is `user_id`.

One is redundant on purpose: `gateway_keys_key_hash_idx` duplicates the unique
index on the same column. The schema declares both, so both are reproduced — the
resolver's plan is chosen against them, and silently "cleaning up" an index the
schema names is how a diff stops being trustworthy.

## Never run this against a live database in CI

`cargo test -p wp-db` asserts on the **text** of this file
(`src/migrations.rs` uses `include_str!`) and on type round-trips. No test opens a
connection, so the suite passes with Postgres absent, stopped, or on fire.
