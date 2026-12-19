# Rust Port — Status

Live state of the migration described in
[`rust-backend-migration-plan.md`](./rust-backend-migration-plan.md). Updated as
each crate lands; the last column is what a reader should trust over any prose.

Last verified: `cargo check --workspace --all-targets` **0 errors, 0 warnings**;
`cargo test --workspace` **1,132 passed / 0 failed / 1 ignored**. No endpoint in the
workspace answers `501`, and no capability is unreachable: the last two holes — the
`NOT_PORTABLE` handlers and the agent loop that had no caller outside its own tests —
were closed in this pass.

---

## 1. Crate state

| Crate | Files | Non-blank lines | Fns | Status |
|---|---:|---:|---:|---|
| `wp-types` | 13 | 1,620 | 46 | **done** |
| `wp-core` | 16 | 2,636 | 138 | **done** |
| `wp-db` | 40 | 4,890 | 230 | **done** |
| `wp-stream` | 7 | 1,342 | 89 | **done** |
| `wp-adapters` | 58 | 9,580 | 496 | **done** |
| `wp-auth` | 37 | 6,907 | 360 | **done** |
| `wp-proto` | 26 | 3,979 | 189 | **done** |
| `wp-features` | 60 | 11,434 | 556 | **done** |
| `wp-admin` | 43 | 7,879 | 355 | **done** |
| `wp-api` | 213 | 32,246 | 1,579 | **done** |
| `wp-oauth` | 6 | 894 | 57 | **done**, new crate |
| `wp-cli` | 13 | 2,361 | 157 | **done** |
| | **532** | **85,768** | **4,252** | |

Every file is at or under **300 non-blank lines** (the maximum is exactly 300), and
**every file** opens with a `//!` header — both are build errors otherwise
(`missing_docs = "deny"`, and the budget check from `code-conventions.md`).

`wp-oauth` is its own crate because the Codex redirect URI is
pinned to `http://localhost:1455/auth/callback`: a port that only one process can
hold, and a flow state that must survive a request landing on another replica. It
carries the loopback callback server, the pending-sign-in store and the id-token
claim reader, and `wp-api` depends on it for the four `/oauth/codex/*` routes and for the second listener `wp-api` opens when `CODEX_OAUTH_PORT` is set. It has no binary of its own: a second binary existed only because the TypeScript flow state was a module-level `Map`, and that reason died when the state became a row.
Sign-in state is a `codex_sign_ins` row (added to `prisma/schema.prisma` so the
TypeScript `db push` keeps the table) rather than a process `Map`, and the claim is
one conditional `UPDATE … WHERE state = $1 AND status = 'pending'` because an
authorization code is single-use upstream.

For comparison the TypeScript backend is 28,161 lines across 134 files, of which
17,900 are non-blank code and 27.8% is comment. The port is ~4× that line count,
which is what `serde` structs, explicit error enums, four public items per line of
behaviour, and a test module per invariant cost. `wp-api` is large because it is
the composition crate: 211 files of thin handlers, not 211 files of logic.


## 2. Build and test

```sh
cargo check --workspace --all-targets
cargo test  --workspace
cargo run -p wp-cli -- --help
```

Two gates guard the crate tree, and neither is part of `bun run verify`:

```sh
cargo clippy --workspace --all-targets -- -D warnings
bun run check:crates
```

The `-- -D warnings` flag **is** the gate: a bare `cargo clippy` prints the same
lints and exits 0, which is how four functions sat at 107 to 161 lines while the
guide said 80 and every build was green. `check:crates` enforces the three
measured rules — 300 non-blank lines per file, a `//!` header on every file, and
**80 non-blank lines per function** — as a ratchet: it found all four of those
functions the first time the function rule existed.

`cargo test` needs **no Postgres, no network, no credential and no Docker**. That
is a hard rule inherited from the TypeScript suite: every seam is a trait, so
time, HTTP, Redis and Postgres are all injected. It is also the reason the port
could be verified at all before the database layer was complete.

The Rust workspace does **not** participate in `bun run verify`. Two toolchains in
one CI gate is a separate decision and has not been made.

## 3. Deviations from the plan

| # | Plan | As built | Why |
|---|---|---|---|
| 1 | one `wp-features` crate | split into `wp-features` (what a *model* can do) and `wp-admin` (what an *operator* looks at) | Twelve services in one crate could not be ported to the 300-line budget honestly. The split is also the real seam: features depend on a `ChatExecutor` trait, admin depends on the catalogue. |
| 2 | `wp-stream` owns all framing | `wp-proto` carries a small private `wire.rs` | `wp-proto` was built while `wp-stream` was still a skeleton. The two should be reconciled: `wp-proto`'s framing helpers delegate to `wp-stream`. |
| 3 | TLS via rustls | `reqwest` with `native-tls` | `ring`'s build script cannot run `cl.exe` here. Recorded in the plan §2 and the guide §3. |
| 4 | `jsonwebtoken` crate | `hmac` + `sha2` (HS256), `rsa` + `p256` (JWKS) | Same reason: `jsonwebtoken` depends on `ring`. |

## 4. What the port surfaced

Three real bugs in the TypeScript backend and one behaviour worth a decision, all
written up in [`rust-port-findings.md`](./rust-port-findings.md):

- **A refresh token was accepted as an access token** (7-day credential usable
  where a 24-hour one belongs, on every surface that accepts a dashboard JWT).
- **`sanitiseRedirect` accepts `/\evil.com`**, which browsers read as
  `//evil.com` — an open redirect immediately after login.
- **`LAST_ROLE_ADMIN` only fires when the wildcard is removed**, so an instance
  can be left with no role able to administer roles and no bootstrap path.
- **`sweepSessions()` deletes by `createdAt` and ignores `revokedAt`**, so it can
  sign out live sessions. Fixed in the port rather than translated: see §5.

Plus eleven deliberate behaviour differences (D1–D11 in that file). The most
consequential are that a password over 71 bytes is now **refused** instead of
silently truncated (D1: bcrypt reads at most 72 bytes including the NUL, so the TS
side let two different long passwords authenticate each other), that a model sync
keeps only ids the price snapshot can name (D7), and that Codex sign-in state is a
row rather than a process `Map` (D9). D8 is small and was still a live bug: the
webhook Test button routed through the dispatch filters, so a webhook subscribed
only to `budget.threshold` clicked Test, received nothing, and reported success.
D10 and D11 come from running the worker for the first time: the TypeScript used a Redis
lease per job and a 60-second dedupe window on a six-hour sweep (which suppressed
nothing), and the port claims its own row instead of taking a lease and widens the
credential window to twenty-four hours.

## 5. What is not ported

| Area | State |
|---|---|
| `apps/web` (React dashboard) | out of scope by design — the plan ports the backend only |
| Session retention sweep | **ported, and R1 is fixed** - `crates/wp-api/src/jobs/sessions.rs`. The TypeScript deleted by `createdAt` and never looked at `revokedAt`, so it could sign out live sessions. The port deletes revoked rows past retention, and a *live* row only when `COALESCE(last_used_at, created_at)` is older than `max(retention, auth.refreshTokenTtl)` - at which point every token minted from it has provably expired. A refresh lifetime longer than the retention therefore *extends* the live cutoff instead of shortening it, which is R1 with a different trigger |
| `deepseek_web` model discovery | no catalogue a stored credential can read **and** no models.dev entry, so the sync still answers `NO_CATALOGUE` with a message naming both. `opencode_zen` and `opencode_go` had the same shape and no longer do: `crates/wp-api/src/routes/admin/providers/ask.rs` takes their list from models.dev, keyed by the same billing id the price snapshot already uses |
| Prisma migration workflow | replaced by `crates/wp-db/migrations` + `sqlx::migrate!`, applied as the first boot step of every Rust role under sqlx's advisory lock. A database built by `prisma db push` is **adopted**: `0001` is already true of it, so the row is recorded as applied instead of the file re-run, and `0002_schema_parity.sql` adds the six tables and nine columns that schema never had (`catalog_providers`, `codex_sign_ins`, `conversation_runs`, `notifications`, `plugins`, `provider_logos`, plus `"cacheRead"`, `"cacheWrite"`, `usedCount`, `scope`, `client_profile`, `model_checks`, `archived_at`, `plugin_id`, `auto_capture`). `prisma/schema.prisma` is now only what the TypeScript image generates its client from; `db push` is a manual dev command, and dropping `_sqlx_migrations` is survivable: the next boot re-adopts the baseline (it only ever records `0001`, never runs it twice) and `0002` is written entirely as `IF NOT EXISTS` |
| Catalogue sync, quarantine sync | not ported, and both are per-replica loops that own in-process state: the listing is now cached for `MODEL_CATALOG_TTL_MS` in `wp-api/src/wiring/catalog_cache.rs`, so a timer would only pre-warm it, and the quarantine set is applied per request from the account rows. There are therefore **no per-replica loops left**, and `boot` has four steps, not five |

Model discovery for the two OpenCode providers now comes from models.dev rather than
from the operator's keyboard. `opencode_zen` and `opencode_go` declare
`DiscoveryKind::Custom` with `models_url: None` - there is no URL a stored credential can
read - so the sync used to answer `NO_CATALOGUE` and tell you to type model ids by hand.
`crates/wp-api/src/routes/admin/providers/ask.rs` takes the list from
`wp_admin::pricing::catalogue_ids`, keyed by the same billing id the price snapshot
already uses, and says so in the envelope (`source: "models.dev"`) instead of reporting a
sync that reads as if the provider had answered. This is a dead end removed, not a second
source of truth: `filter_sync_models` keeps only ids the price snapshot can name, and that
snapshot *is* the models.dev payload, so an id models.dev does not list could never have
survived a sync anyway. Only `NO_CATALOGUE` falls back - a 401 stays a 401, because
answering a third-party list after a refused credential would turn a broken account into a
green sync. Measured on the running stack: `opencode_go` 34 -> 47 ids, `opencode_zen`
20 -> 146, and `/api/models` 93 -> 230 rows.
All four boot hooks are real, so the row that used to be here - "two of the four are
empty" - is gone. `ensure_system_roles` writes the seed plan from `wp_auth::seed` into
`roles` (`wiring/role_seed.rs`): without it a fresh database has a `roles` table and no
rows, and because registration refuses once any user exists the instance has **no way
in**. Both statements are written so a second boot writes nothing
(`ON CONFLICT (name) DO NOTHING`, and `AND NOT system` on the flag restore), and the
plan's bootstrap assertion is checked **before** the first write rather than after -
discovering a missing `admin` halfway through having created two roles is the moment to
say so. `load_instance_settings` reads `system_settings` into the snapshot the request
path already holds, and reports `Snapshot::stored_count()` rather than the row count: a
stored key this build no longer declares is ignored by the load, so counting rows would
report "1 setting loaded" on an instance where every live setting is still the
environment default.

`start_background_work` starts the five loops in `crates/wp-api/src/jobs/`: the price
snapshot, scheduled tasks, session retention, credential expiry and the OIDC sweep. They
run in the process whose `WAYPOINT_ROLE` is `worker` or `all`, which is why there is a
`waypoint-worker-1` container again - a Rust one this time - and it holds the handles
rather than detaching them, so the worker's `/healthz` answers **503** the moment a loop
has stopped instead of reporting a healthy process with a dead scheduler. None of the
five takes a Redis lease. Every one of them is either idempotent (a fetch plus an upsert,
a delete by deadline) or claims its own row in the same statement that reads it
(`UPDATE scheduled_tasks SET next_run_at = $2 WHERE id = $1 AND next_run_at <= $3`), so
two replicas cannot both run a task and there is no lock to leak. The cost is stated
where it is paid: a crash loses one occurrence instead of retrying it.

Nothing on this list is a Rust limitation. The three that used to be listed as
"cannot": the catalogue request builder exists (`wp_adapters::discovery`), the
`McpServerRow → McpServerRecord` projection already existed, and the webhook `Http`
seam already existed.

The price snapshot's **write** path is the one gap this table never listed, because it
looked like it had one: `crates/wp-admin/src/pricing/` carried the parse, the staleness
rule and a `PricesSync` permission, and nothing ever wrote `model_prices`, so the
dashboard's *Refresh prices* button answered 404 while every test was green — the
"control with no reader" bug class, this time with a route-shaped hole.
`routes/admin/prices.rs` and `wiring/price_store.rs` close it: `GET /prices` for any
session, `POST /prices/sync` behind `prices.sync`, one transaction per snapshot, the
TypeScript's report field for field, and no pruning (rows from provider metadata and
from aliases are not in the models.dev payload, and deleting them makes those models
unnameable, which makes them unroutable).

The **public MCP endpoint** (`POST|GET /mcp/<slug>`) is the third instance of a
contract whose only caller was its own test. `crates/wp-features/src/mcp/endpoint.rs`
implemented every rule the spec makes observable - the `Accept` check before the slug,
200 JSON for a request, 202 with no body for a notification, 405 for `GET`, 404 for an
unknown or disabled slug - and five tests asserted them against a canned transport.
Nothing mounted it: `POST /mcp/<slug>` answered 405 from the *dashboard's* `/mcp/{id}`
(PATCH/DELETE), which is what a browser client saw as "mcp not working". The mount is
now four lines in `routes/public/mod.rs` over `routes/public/mcp_gateway.rs`: load the row
by slug, hand the handler that row and `AnyTransport`, render the answer. Verified live
against this stack through nginx - `initialize` returned the registered server's own
`serverInfo`, `tools/list` returned its seven tools, a notification answered 202 with a
zero-length body, `GET` answered 405, an unknown slug answered 404 naming it, and a
`tools/call` on the `filesystem` server listed `/app/packages`.

That work also found a **deployment** regression from the image swap, which is a Rust
port fact and not a TypeScript one: `mcp_servers.command` is `bunx` for every registered
server, because the TypeScript image *was* Bun and supplied the runner for free. The
`debian:bookworm-slim` runtime has no interpreter, so every `stdio` server failed with
`could not start bunx: No such file or directory (os error 2)` and the console showed a
red status with a message that reads like a broken server. `crates/Dockerfile` now copies
the Node 22 runtime in (not from apt: bookworm ships Node 18 and the registered packages
declare 20 or newer) and installs a two-line `bunx` shim in front of `npx`, because
rewriting operator data to match an implementation change is how a registration silently
becomes a different command. The `filesystem` server's `/app/packages` argument is
satisfied by copying `packages/` into the image for that registration - the only
non-binary content in it, and the directory an operator chose to hand the model.

A `stdio` **spawn** then turned out to be wrong in two ways that no test could see
(`docs/rust-port-findings.md` F15): it shut stdin immediately after writing the line, so a
server that answers after its own I/O read the EOF first and exited 0 with no reply
(observed as `502 MCP server "shadcn/ui" exited (code 0)` on `tools/call`, while
`tools/list` worked because it answers synchronously); and it never sent `initialize`,
which the spec makes the first message of a session. `SpawnRequest` now carries
`handshake`, the spawner writes the handshake then the caller's message, **holds stdin
open**, reads stdout until the requested `id` arrives, and only then kills and reaps.
`tools/list` and `tools/call` both answer 200 through the public endpoint afterwards, and
`search_items_in_registries` returns real items.

Running the port against this machine's Docker Desktop stack is `docs/rust-deploy.md`:
the overlay that swaps only the `api` image, the healthcheck that changes with it, the
commands in the order they work, and the three services that deliberately stay on the
TypeScript image.

The row that used to sit at the top of this table — "the streaming gateway-tool loop
is not wired" — was the port's one remaining *functional* hole rather than a missing
feature. `run_loop` existed and was tested, but no request path called it:
`mcp: true` computed a permission gate and then made a single provider call, so a
model that asked for a tool produced `finish_reason: tool_calls` with nothing
executed and an empty reply. It is wired now, and the proof is a route-level test
(`a_tool_asking_turn_runs_the_gateway_tool_and_answers_after_it`) rather than a unit
test of the loop: two provider calls, one `[DONE]`, one usage row whose
`upstream_attempts` is 2. The lesson is recorded in `rust-porting-guide.md` §5: a
capability whose only caller is its own test is not ported.

The same failure class had a second instance, found by grepping for the seam rather
than trusting the tests: `People::context` — the reader every public surface uses to
assemble personalization — was implemented over Postgres as `PersonContext::default()`.
So the dashboard saved memories, knowledge entries, skills and quick answers, each
route called `personal_prompt`, and the answer was always "this person has nothing".
Every test still passed, because the route tests inject a stub person and the stub
answered what they scripted. It is real now (`seams/pg/people.rs`: five reads, each
ciphertext column opened with `PERSONALIZATION_KEY`, unopenable rows dropped rather
than emptied) and the proof is again at the route: `chat/tests/person.rs` asserts the
stored fact arrives as the leading system message of the request the **adapter was
handed**, which needs `RecordingAdapter::requests()` because a memory is context and
never appears in a response body. `personalize: false` is asserted the same way, from
the other side.

## 6. Verification, and why it is credible

Three commands, all green at the time of writing, and none of them needs Docker:

```sh
cargo test --workspace                                   # 1,145 passed / 0 failed / 1 ignored
cargo clippy --workspace --all-targets -- -D warnings     # 0 warnings
bun run check:crates                                      # 300 non-blank lines + a //! header
```

The `-D warnings` flag is the gate rather than decoration: a bare `cargo clippy` prints
exactly the same lints and **exits 0**, so a CI step without the flag is a step that
reports success and blocks nothing. Turning the flag on found eleven real findings on
code that had been "clean" for weeks, including four functions over the documented
80-line budget — the lint and the budget disagree (clippy warns at 100), so the
project's own rule was the stricter one and nothing was enforcing it.

`cargo test --workspace` runs **1,145 tests with no Postgres, no network, no
credential and no Docker**. That is not a convenience: it is the only reason the
port could be verified before the database layer existed, and it forced every seam
(a clock, a transport, a row store) into a trait.

The tests that would actually catch a regression are the ones named after an
invariant, not after a function. Examples of the shape:

| Invariant | Test |
|---|---|
| A streamed request must not run a silent buffered generation | `a_streamed_request_makes_no_buffered_call_and_writes_one_row` |
| `done` is emitted exactly once | `a_second_terminal_event_does_not_close_the_stream_twice` |
| Each protocol gets its own error envelope | `one_refusal_is_rerendered_in_each_surface_own_envelope` |
| The admission slot is held until the stream ends | `the_admission_slot_is_held_until_the_response_stream_ends` |
| Quarantine is applied after capability narrowing | `quarantine_is_applied_after_capable_accounts` |
| A refresh token is not an access token | `a_refresh_token_is_not_an_access_token` |
| A stored fact must reach the provider request, not just the assembler | `a_stored_memory_travels_to_the_provider_request` |
| A capability whose only caller is its own test is not ported | `a_tool_asking_turn_runs_the_gateway_tool_and_answers_after_it` |
Three of those tests were **written against a green build and failed immediately**
— which is the point. Two exposed real defects that the type checker could not see
(the Gemini error envelope had no `status`; the Ollama error path returned the
dashboard envelope where Ollama needs a bare string), and one exposed a genuine
substring-vs-frame bug in a test (`message_stop` appears twice in a single SSE
frame, so counting substrings said 2 termini where there was 1).


## 7. Definition of done for the workspace

The port is finished when all of these hold, and the table in §1 is the evidence:

1. `cargo check --workspace --all-targets`, `cargo clippy --workspace --all-targets --
   -D warnings` and `cargo test --workspace` are clean.
2. No `.rs` file exceeds 300 non-blank lines and no function exceeds 80, both
   enforced by `bun run check:crates` rather than by review.
3. Every file carries a `//!` header and every public item a `///` — which is a
   build error, not a review note (`missing_docs = "deny"`).
4. Every invariant listed in the porting tasks has a test **named after it**.
5. `docs/rust-port-findings.md` carries every behaviour difference, so nobody
   discovers one in production.
