# Findings From the Rust Port

Bugs and contradictions found in the **TypeScript** backend while porting it to
Rust. A port is the most thorough code review a codebase ever gets: every line is
re-derived from its purpose, so a line whose purpose does not hold up becomes
visible. This file is that output.

Each entry is either **fixed in the port** (and therefore a behaviour difference
the TS side may want to adopt) or **recorded and left** (because the fix needs a
decision, not a translation).

Severity is my judgement of what it costs the running deployment.

---

## Fixed in the port

### F1 — A refresh token was accepted as an access token

**Severity: high.** `verifyToken` never checked the `type` claim.

`refreshTokenUserId` requires `type === "refresh"`, so a refresh token cannot be
used to renew. But nothing stopped the reverse: a **refresh** token (7-day
lifetime) presented as an access token (24-hour lifetime) verifies, because the
only difference is an extra claim that the access path never looks at. Every
protocol surface that accepts a dashboard JWT inherits this, so a leaked refresh
token was usable directly for 7 days without any renewal.

This is the same class of bug AGENTS.md §7 already describes for the other
direction — "without the `type` claim any leaked access token mints a fresh 24h
session indefinitely" — so the check was added on one side and the mirror case
was never noticed.

**Port:** `AccessClaims` and `RefreshClaims` are distinct types, and
`AccessClaims::from_json` rejects a payload carrying `type: "refresh"`.
Test: `verify::a_refresh_token_is_not_an_access_token`.

**TS fix:** one line in `verifyToken` — reject a payload whose `type` is
`"refresh"`.

### F2 — `sanitiseRedirect` accepted `/\evil.com`

**Severity: medium.** An open redirect.

The validator rejects `//evil.com` (protocol-relative) and any absolute URL, but
not a value starting with a backslash. Browsers normalize `\` to `/`, so
`/\evil.com` is read as `//evil.com` and navigates off-site **after a successful
login** — the exact moment a user is most likely to trust where they landed.

**Port:** `/redirect.rs` rejects any target whose second character is `/` or `\`,
and rejects control characters.
Test: `redirect::a_redirect_target_is_a_local_path_and_never_a_protocol_relative_one`.

**TS fix:** extend the existing regex from `^\/(?!\/)` to also exclude `\\`.

### F3 — `LAST_ROLE_ADMIN` only fired on wildcard removal

**Severity: high.** It can brick an instance.

The guard protects "the only role that can administer roles", but it was
implemented as "the role lost its `*`". A role that explicitly lists
`roles.manage` — no wildcard — passes the check, so removing that one grant from
every such role leaves **no role able to administer roles**, with no bootstrap
path from the UI. AGENTS.md §7 already says "Once the first admin role is edited
there is no bootstrap path from the UI"; this is a way to reach that state by
accident.

**Port:** `guard_role_edit` checks the transition *can-manage-roles →
cannot-manage-roles* across every other role. The wildcard is a subset of "can
manage", not the definition.
Test: `roles::removing_the_last_role_admin_is_refused_checked_across_every_other_role`.

**TS fix:** test for `hasPermission(role.permissions, "roles.manage")` (which
already expands `*`) instead of testing for the wildcard string.

### F4 — An OIDC error message included the provider's response body

**Severity: medium.** A credential in the logs.

`OidcError` embedded the first 200 characters of the provider's response in its
message. That message goes into the log and, on some paths, into the HTTP
response. A token endpoint error body can carry an authorization code or a
`client_secret` echo, so this is a secret written to disk in a field nobody
thinks of as secret.

**Port:** the error carries the status code only — the same redaction rule
`wp-core::error` applies everywhere else.
Test: `oidc::an_sso_error_reports_the_provider_status_and_not_its_body`.

**TS fix:** drop the body from the message; log it only at `debug` with the
existing redaction helper.

### F5 — Two expiry comparisons were off by one boundary

**Severity: low.** Both `< now` where `<= now` is correct, so a row expiring at
exactly this instant was still usable for up to one clock tick. Narrow, but it is
the wrong direction: an expiry check should fail closed.

**Port:** `<=`.
Tests: in `oidc::state` and `oidc::ticket`.

### F6 — Two implementations of backup-code comparison, one not constant-time

**Severity: low.** `totp.ts` compared with `timingSafeEqual`; `second-factor.ts`
compared the same values with `===` and documented a reason that did not hold
(both operands are server-side derived, but the comparison leaks a prefix length
either way, and having two implementations guarantees the weaker one is the one
some future caller reaches for).

**Port:** one constant-time comparison, used by both call sites.

### F7 — A login for an SSO account spent a full bcrypt verification

**Severity: low.** Cost 12 is deliberately expensive; the SSO path paid it for
nothing.

`passwordHash` for an SSO account is `sso:<random>` in a NOT NULL column, so
`verify` ran a full bcrypt comparison against a value that can never match. This
is a small amplifier on the exact CPU-spending path AGENTS.md §7 says captcha
ordering exists to protect.

**Port:** `is_local_password_hash` is checked **before** the comparison; the
answer is the same `LOGIN_FAILED`, without the hash.

### F8 — A custom endpoint produced `/v1/v1/models`

**Severity: medium.** Makes model sync and the credential probe fail for every
account that carries its own endpoint, which is the normal shape for a mirror, a
proxy or a self-hosted compatible API.

`fetchModelsFromProvider` built its URL by concatenation:

```ts
url = account.endpoint ? account.endpoint + (discovery.path ?? "/models") : base;
```

`anthropic`'s discovery path is `/v1/models` and an operator who mirrors the API
sets `endpoint = https://mirror.example/v1`, so the request went to
`https://mirror.example/v1/v1/models`. The answer is a 404, which the route
reported as `anthropic /models returned 404`, pointing at the credential rather
than at the doubled segment. Whether it happens depends only on whether the
operator's endpoint already carries the version prefix — both spellings are
correct in their own documentation, so neither side looks wrong.

**Port:** `wp_adapters::discovery::join_discovery` drops the path's leading
segment when it repeats the base's last segment. Test
`an_account_endpoint_replaces_the_catalogue_base` asserts the joined URL and that
`/v1/v1/` never appears; `a_sentinel_endpoint_is_never_joined_as_a_host` covers
the other trap in the same function (`deepseek`'s endpoint presets are the
sentinels `api`/`web`, not hosts).

### F9 — No TypeScript defect: the port's own hole, recorded because it will recur

Not a bug in this codebase, and listed here anyway because it is the finding with the
highest chance of being repeated by anyone else porting this repo: the Rust `People`
seam answered `PersonContext::default()` while the dashboard's five person tables were
written and never read. Nothing downstream could tell "this person stored no facts"
from "nobody ever looked", so memories, knowledge, skills, quick answers and the
personalization profile were all silently inert. It was found by auditing the
`seams/pg/` implementations for SQL of their own, not by a failing test: the route
tests inject a stub, so the stub's answers were the only ones any test ever saw.

Two properties made it invisible, and both are worth checking in any port: the seam
returned a **plausible** value rather than an error, and the value it returned is the
one the caller produces when the table is empty. The fix is the real query; the
guard against a repeat is the route-level test asserting the stored fact arrives in
the **request handed to the adapter**, which is the only place assembled context is
observable at all.

---

### F10 - No TypeScript defect either: a two-statement SQL literal only a live database rejects

The OIDC sweeper's SQL was one string holding two `DELETE`s separated by a semicolon. sqlx
sends a prepared statement, a prepared statement carries exactly one command, and Postgres
answered `cannot insert multiple commands into a prepared statement`. Nothing caught it:
the sweeper has a unit test, and that test uses a fake store, so the statement was never
executed until the worker ran the loop in a container and logged the error a minute after
boot.

The finding is about the test, not the SQL. A query is only verified by a database, so the
answer is the cheap approximation that would have caught it: the constants are one
statement each now, and the test asserts the absence of an interior semicolon - a
structural property of the string, which is the part a unit test *can* see - beside the
breakdown of which table each statement touches.

---

### F11 - No TypeScript defect: three responses the port answered that no page could read

Three endpoints answered a **plausible** shape rather than the one the dashboard consumes, and
the failure mode is the same each time: the browser unmounts the React root, so the page is
blank and nothing is logged server-side.

| Endpoint | Answered | The page reads |
|---|---|---|
| `GET /cache` | `entries`, `expired`, `hits`, `savedUsd`, `counters` | `enabled`, `ttlMs`, `maxEntries`, `entriesList[]` |
| `GET /users/roles` | a bare array of roles | `data.roles` **and** `data.catalog.{permissions,templates}` |
| `GET /system/routing` | `{strategy}` | `{strategy, maxRetries, strategies[], accounts[]}` |

`/console` died on `data.maxEntries.toLocaleString()`, `/console/users` on
`catalog.permissions`, `/console/settings` on `for (const a of data.accounts)`.

Two things made this invisible. First, `data` is `any` on the client (it is cast from an axios
body), so TypeScript has nothing to compare, and Rust's `json!` cannot know which keys a page
reads. Second, the route tests were written from the same idea as the handlers, so they asserted
the shape that existed rather than the shape in use. A field the producer forgets is not a
compile error on either side of the wire; it arrives as `undefined` and only the render fails.

The cheap approximation that does work: **a route test that names the fields the page reads**, and
for the pure parts (`catalog`, strategy options, the normalised routing document) assertions that
each field is present and non-empty. Both were added. `/cache` also gained a real aggregate
instead of a placeholder — `saved_usd` weighted by `hits`, which is the one number on that page
that was wrong for a different reason (`wp_features::cache::overview` answered zeros, and the
`"toolCalls"` column was unquoted in the same file, so `find` never matched and the cache never
hit at all).

---

### F12 - No TypeScript defect: four envelopes the port wrapped twice, and one it did not wrap at all

F11 was the wrong *shape inside* the envelope. This is the envelope itself, and it is a
mechanical mistake worth naming separately because the same `ok(json!({...}))` appears in every
hand-written route: `ok()` already wraps its argument in `{success, data}`, so passing it a body
that carries its own `data` answers `{success:true, data:{data:[...]}}`.

| Endpoint | Answered | The page reads | Symptom |
|---|---|---|---|
| `GET /providers/{p}/models` | `data:{data:[ids], details:[]}` | `data.data` | `n.map is not a function`, **React root unmounted**, blank page |
| `POST /providers/{p}/models/sync` | same double wrap | `data.data`, `data.skippedModels` | sync looked silent |
| `POST /providers/{p}/models/test` | `data:{success:false}` | `data.success` / `data.error.message` | a failing test read as a passing one |
| `POST /oauth/codex/poll-callback` | `data:{pending, status}` | `data.success` | the dialog said **"Connected"** on the first poll, before any sign-in |
| `GET /quota` | `data:[cards]` | `data.{accounts, usage, meteredProviders}` | "No account has a readable meter yet" over five accounts |

The last row is the opposite error — not wrapped twice but not wrapped where the page wanted an
object — and it is the more interesting one, because the cards it *did* send were correct. Two of
five accounts had a genuinely unreadable meter (a 401) and three published none, so the sentence
was almost true; the page was simply reading `undefined.accounts`.

Both live failures were only visible in a browser. The provider page had passed a route test that
asserted `data[0].id` — which the double wrap made `data.data[0].id`, and the test read the value
it had just written. The remedy that stuck is `respond::raw(body)`, a flat answer with **no**
envelope plus a test that asserts the two shapes are different, applied to every route whose
page reads `data.<field>` off its own POST; and a probe pass that rejects any body where
`body.data.data` exists. 68 captured responses were checked against that rule.

---

### F13 - No TypeScript defect: a write with no body is not a 415

`apps/web/src/hooks/useConversations.ts:137` creates a chat with `api.post("/conversations")` —
no second argument, so axios sends **no body and no `Content-Type`**. The dashboard answered
`415 Unsupported Media Type` and the browser logged `Failed to load resource: the server
responded with a status of 415`; the conversation was never created, so every "new chat" the
operator pressed in the last month silently did nothing.

Cause is structural rather than a typo: axum picks the `Json<T>` extractor **by the
`Content-Type` header**, so all 44 dashboard write handlers (`Json(body): Json<Value>`) refuse a
request that declares no media type — before any handler code runs, which is why no handler
logged it. The TypeScript never had this failure shape because every handler reads its body as
`c.req.json().catch(() => ({}))`: a missing or unparsable body is an **empty object**, and the
handler's own validation then answers 400 naming the field it wanted.

The remedy is `middleware::json_body::fill_absent_json`, one layer in front of the router rather
than 44 extractor edits — the same reasoning `AGENTS.md` §9 records for `auditMutations()`:
register the concern once so a writer added later cannot be missing it. It acts only when the
request genuinely has no body (a `POST`/`PUT`/`PATCH` with no `Content-Type`, no
`Transfer-Encoding`, and no `Content-Length` or one that is exactly `0`), substitutes `{}` with
matching `Content-Type`/`Content-Length`, and passes every other request through **without
reading its body** — which is what keeps SSE and a 25MB upload unchanged. Six tests, one of
which is the counter-experiment: the same request without the layer is still 415, so the test
above it is evidence rather than decoration.

The lesson is about which failures a type system can see. `Json<Value>` is the right type for
"a JSON object"; it is the wrong type for "the body a browser sends when it sends nothing", and
the two differ by a header the client never sets. A route test built from the same idea as the
handler (`Json(json!({}))` in, `Json(json!({}))` out) cannot ever notice.

### F14 - No TypeScript defect: the public MCP endpoint had a full contract test and no route

`POST /mcp/<slug>` — the endpoint the whole MCP feature exists for — answered **405** on the
ported stack. So did `GET /mcp/<slug>`. An external MCP client (Claude Desktop, Cursor, the
harness itself) could not reach a single registered server, while the dashboard listed both
of them with green switches.

Nothing was unimplemented. `crates/wp-features/src/mcp/endpoint.rs` already carried the
entire public contract in one generic: `Gateway<T, F>` with `PublicRequest::{post,get}`,
`GatewayResponse { status, body }`, `Dispatch::{Answered, Dashboard}`, the `Accept` check
that answers **406 before the slug is looked up**, 200 JSON for a request, **202 with no
body** for a notification, **405** for `GET` on a reachable row, **404** for an unknown or
disabled slug, and 502 for an upstream failure. Five tests asserted every one of those rules
against a canned transport. What was missing was four lines of mounting: `wp-api` registered
only the dashboard's `/mcp`, `/mcp/check-all`, `/mcp/{id}` (PATCH/DELETE) and
`/mcp/{id}/probe`, so axum matched `POST /mcp/<slug>` against nothing and answered 405 —
the same status the spec reserves for `GET`, which is why the number looked like a protocol
mistake rather than a missing route.

This is the **second** instance of the class the status document already records ("a
capability whose only caller is its own test is not ported"), which is what makes it worth a
finding: the first one was the agent tool loop, and the reason both were invisible is the
same. A test that constructs the generic directly proves the generic; it cannot notice that
production never constructs it. The check that would have caught it is a test that walks
`routes::MODULES` and the route table and compares them — which exists (`coverage`) but only
for the dashboard's own prefixes, because `/mcp/<slug>` is public and was not in the table.

The mount is `routes/public/mcp_gateway.rs` plus one route in `routes/public/mod.rs`. Two
details cost an iteration each and are recorded here because they will recur:
- the path parameter **must be spelled `{id}`**, because the admin router already owns
  `/mcp/{id}` and axum's matcher refuses two names for one segment (`insertion failed:
  conflicting route …`). The value is a slug; the identifier is not.
- the lookup is **synchronous** (`move |asked| (asked == slug).then(|| row.clone()).flatten()`)
  so the route table's decision does not depend on a database round trip. An `async` resolver
  compiles and makes "is this path the gateway's?" a question with two answers.

Verified against the live stack: `initialize` returned the registered server's own
`serverInfo` (`{"name":"shadcn","version":"1.0.0"}`), `tools/list` returned its seven tools,
a notification answered 202 with a zero-length body, `GET` answered 405 with the no-stream
message, an unknown slug answered 404 naming it, and `tools/call list_directory` on
`filesystem` listed `/app/packages`. The request log for the window read `200 x3, 202 x1,
404 x1, 405 x1` — the six probes and nothing else.

### F15 - No TypeScript defect: a stdio spawn that closed stdin and skipped the handshake

`tools/call` through the public endpoint answered **502** with `MCP server "shadcn/ui" exited
(code 0)`, reproducibly, while `tools/list` on the same server answered fine. Two defects in
`StdioSpawner`, both invisible to every test because the tests use a fake spawner:

1. **`stdin` was shut immediately after the line was written.** A server that can only answer
   after its own I/O (a registry fetch, a child process) reads that EOF first, ends its read
   loop and exits 0 with no answer. `tools/list` survived because shadcn answers it
   synchronously; anything that waits did not. The TypeScript kept the session open and read
   until the matching `id`, which is exactly the difference.
2. **No `initialize`.** The transport is one process per request, so the caller's message was
   the only line the server ever saw. The spec makes `initialize` the first message of a
   session; a bare `tools/call` is a session that never started.

The remedy is in `crates/wp-features/src/mcp/`: `SpawnRequest` gained `handshake`, set by
`needs_handshake` (false only for `initialize` itself); `TokioSpawner` writes the handshake
line then the caller's message, **flushes and holds stdin open**, reads stdout line by line
until the requested `id` arrives (`read_until_answered`), and only then kills and reaps. A
notification gets a `NOTIFICATION_GRACE` of 250ms instead of a full ceiling of silence.

The lesson is the same one F14 records one layer up, and it is worth stating twice: a seam
with a hand-written double proves the seam, not the spawn. The only thing that found this was
a real `curl` against a real server, and the status code (`502`) named the process rather
than the protocol, which is why the first two probes were read as "the client is wrong".

### D12 - The Rust image runs Node, and `bunx` is a shim in front of `npx`

The TypeScript image **was** Bun, so every registered `stdio` MCP server could spawn for
free. `mcp_servers.command` is `bunx` for both of this instance's registrations, and the
`debian:bookworm-slim` runtime shipped exactly `wp-api`, `ca-certificates`, `libssl3` and
`curl` — so both servers failed with `could not start bunx: No such file or directory
(os error 2)` and the console reported a red status that reads like a broken server.

Two decisions, both deliberate:

**Node comes from the official image, not from apt.** Bookworm ships Node 18; the registered
package (`shadcn@latest`) declares 20 or newer, so an apt-installed Node would spawn and then
fail on an engine check — a worse failure than a missing binary, because the message points at
the package rather than the runtime.

**`bunx` is a two-line shim, not a data migration.** Rewriting `mcp_servers.command` to `npx`
would have fixed this instance and broken the promise that an upgrade does not change what a
registration *means*: `bunx -y <pkg> <args>` and `npx -y <pkg> <args>` are the same request,
but an operator reading the row afterwards would be looking at a command they did not write.
A shim keeps the stored data honest and makes the runner an implementation detail of the image.

The cost is stated where it is paid: the image carries a Node runtime it does not execute
itself (image size 346MB → 347MB, most of Node already shared with the existing base), and a
`stdio` server still runs **inside the api container with the api's privileges**, which
`AGENTS.md` §9 already calls out as the reason only a database-registered command is ever
spawned.

---

## Recorded, not fixed (needs a decision)

### R1 — `sweepSessions()` can delete live sessions

**Severity: high, if it fires.** It deletes by `createdAt < cutoff` and never
looks at `revokedAt`, so every session older than the retention window goes —
including active ones. A user who has been signed in for longer than the window
is signed out by a background sweep, not by anything they did. AGENTS.md §7 says
the trim "deletes **revoked rows only** (deleting a live one signs a device out
as a side effect of a login)", which is what the *trim* does; the separate
`sweepSessions` does not follow that rule.

**Fixed in the port** (`crates/wp-api/src/jobs/sessions.rs`), because by the time the worker
existed the retention policy was a module the port *had* reached, and translating a known
sign-out bug would have made it the port's bug. The port deletes revoked rows past the
retention, plus the newest-fifty trim the session list already documents, and deletes a
**live** row only when `COALESCE(last_used_at, created_at)` is older than
`max(retention, auth.refreshTokenTtl)` - the point at which every token minted from that
row has provably expired, so removing it cannot sign anyone out. The second half matters:
using the retention alone resurrects R1 for anyone whose refresh lifetime is longer than
it, and `a_longer_refresh_lifetime_extends_the_live_cutoff` is that case.

### R2 — `services/roles.ts` is not role administration

`roles.ts` in `services/` is actually the **process** role (`api|worker|all`,
`WAYPOINT_ROLE`), while role CRUD guards live in `routes/users-admin.ts`. Two
different meanings of "role" in one codebase, distinguished only by directory.
The Rust port split them (`wp-auth/src/roles.rs` for guards, node role belongs
with startup in `wp-api`), but the naming trap is worth fixing at the source.

### R3 — Password-change does not revoke sessions

Documented in AGENTS.md §7 as deliberate. Recording it here only because it is
the standard mitigation for "a password was known to someone else": after a user
changes a compromised password, every existing session keeps working. If that is
still the intended behaviour, the docs are right and this entry is noise; if it
was never decided, it should be.

---

## Behaviour differences the port introduces deliberately

These are not TS bugs, but the Rust version will not behave identically. Each is
a decision, recorded so nobody discovers it in production.

| # | Difference | Why |
|---|---|---|
| D1 | A password over **71 bytes** is refused instead of silently truncated | bcrypt reads at most 72 bytes including the NUL terminator. TS truncated, so two different long passwords could authenticate each other. Measured, not assumed. |
| D2 | The legacy `base64(iv‖tag‖ct)` encryption format is not readable | `v1:` and the legacy format coexisting is a permanent "which format is this row" bug. Old rows read as *absent* (`decryptSafe` semantics), which is the migration path. |
| D3 | `providers.manage` is absent from the permission catalog | Checked in code, never offered in the role editor. Keeping it out of `ALL_PERMISSIONS` means a role write cannot grant a switch the UI does not show. |
| D4 | Ollama's NDJSON responses also carry `X-Accel-Buffering: no` | TS only set `Cache-Control`. Proxy buffering is not SSE-specific; the header is inert without a proxy. |
| D5 | Gemini and Responses get a duplicate-terminal guard | TS only added the `closed` guard to Anthropic. A duplicated terminal frame closes the client's stream twice and the second close is silent. |
| D6 | No `jsonwebtoken`, `rustls` or `ring` | Their build scripts compile C, which fails here. HS256 is `hmac`+`sha2`; JWKS verification is `rsa`+`p256`. All pure Rust. |
| D7 | A model sync keeps only ids the price snapshot can name | TS had three tiers; tiers 2 (alias row) and 3 (provider metadata written as an unpriced `ModelPrice` with `source: "provider"`) are not ported, because a discovery listing yields ids and nothing else. A provider whose ids lag models.dev therefore loses those models until the snapshot catches up. The alternative — inventing a price row from a listing — makes `buildModelCatalog` name a model whose cost is unknown, and AGENTS.md §11 trap 9 already treats an unnameable model as unroutable. |
| D8 | The webhook Test button delivers even when the row is inactive or does not subscribe to `request.failed` | Routing a test through `Dispatch`'s filters made the button decorative: a webhook subscribed only to `budget.threshold` would click Test, receive nothing, and report success. A test that can only fail is not a test. |
| D9 | Codex sign-in state lives in a table, not a module-level `Map` | TS kept pending flows in the process that listens on 1455, so two replicas would each hold half the flows and a poll could land on the wrong one. `codex_sign_ins` is a row with a conditional claim (`WHERE state = $1 AND status = 'pending' AND started_ms > $4`) in one statement, because an authorization code is single-use upstream. The cost is a new Prisma model, which AGENTS.md's `db push` rule makes mandatory: a table the schema does not know is dropped on the next container start. |
| D10 | The worker claims its own row instead of taking a Redis lease | TS took one Redis lease per job (`SET ... PX ttl NX` plus two Lua scripts, so a missed tick is a retry and an unlocked run is a duplicate charge). The Rust process has no Redis client and no reason to grow one: every loop is either idempotent (a fetch plus an upsert, a delete by deadline) or claims its own row in the statement that reads it (`UPDATE scheduled_tasks SET next_run_at = $2, last_run_at = $3 WHERE id = $1 AND next_run_at <= $3 RETURNING id`), so two replicas cannot both run a task. The cost is stated where it is paid: a crash loses one occurrence rather than retrying it, the reverse of a duplicate charge. |
| D11 | Credential-expiry alerts are throttled per account for 24 hours, not 60 seconds | TS used a 60-second dedupe window on a six-hour sweep, so the window expired long before the next sweep and every sweep re-sent. The window is now the interval it is meant to cover. |

---

## How this list was produced

Every porting task carried the invariant list from AGENTS.md and an instruction
to report anything in the TypeScript that contradicted its own documentation. F1
through F7 came from that instruction; R1 and R2 came from reading a file whose
job turned out to be different from its name.

The general lesson, which is the same one AGENTS.md §"A control with no reader"
records: the bugs that survive are the ones where two places agree about a rule
and a third does not know it exists. F1 is that shape (the `type` claim is
checked on one path only), F3 is that shape (the wildcard is treated as the
definition of a capability), and R1 is that shape (the trim follows a rule the
sweep never heard of).
