# Rust Backend Migration — Decision Study, Effort Model and Modularity Plan

Status: **proposal, not approved**. Phase 0 (measurement) is the only work authorised
by this document. Everything after Phase 0 is gated behind the numbers in §3.

Owner: unassigned. Companion documents: [`code-conventions.md`](./code-conventions.md)
(modularity budgets + comment contract, enforced by `bun run check:budget`),
`../AGENTS.md` (invariants), `../FEATURES.md` (evidence log).

---

## 1. Verdict up front

Porting the backend to Rust costs **~37 person-weeks (≈8.5 person-months)** of
faithful work, which lands at **4.5–6 calendar months** for a three-person team,
or **9–12 months** for one engineer.

It buys **no measurable latency improvement**, because the wall-clock time of a
gateway request is dominated by provider round trips and database round trips,
neither of which Rust changes.

It buys **memory density per replica** and **tail stability under CPU
saturation** — two properties that are worth roughly nothing at the load this
deployment currently runs at.

The recommendation is therefore: **do not port the whole backend.** Run Phase 0,
capture the numbers, then spend two weeks on the four targeted optimisations in
§8 that capture everything the rewrite would have delivered. If Phase 0 proves
the CPU is genuinely saturated, port **one slice** (§9) — not the whole surface.

---

## 2. Measured baseline

Taken on the running stack, not estimated.

> **Build-environment constraint discovered during Phase 1.** `cc-rs` cannot run
> the MSVC front-end from inside a cargo build script here: `cl.exe` fails with
> `D8050: cannot execute ...c1.dll: failed to get command line into debug
> records`. A trivial `cl.exe` invocation with the exact same flags succeeds
> outside cargo, so the failure is specific to the nested spawn. Consequence:
> **no crate whose build script compiles C**. That rules out `ring` (and
> therefore `rustls` and `jsonwebtoken`) and costs us three substitutions, all of
> which are pure Rust: `native-tls` for TLS, `hmac`+`sha2` for HS256 tokens, and
> `rsa`+`p256` for JWKS verification. Recorded in
> [`rust-porting-guide.md` §3](./rust-porting-guide.md), which is binding.

### 2.1 Resource footprint

```
waypoint-api-1       0.01% CPU     77.71 MiB
waypoint-worker-1    1.30% CPU    180.60 MiB
waypoint-web-1       0.00% CPU     14.05 MiB
waypoint-postgres-1  0.00% CPU     30.09 MiB
waypoint-redis-1     2.13% CPU     11.59 MiB
```

The API container is the thing a Rust rewrite would replace. It is using
**0.01% CPU and 78 MiB**. A careless Rust port would plausibly use less memory
and more of the operator's patience; a careful one would land at 15–30 MiB. The
saving is ~50 MiB on a host with 8 GiB.

### 2.2 Source volume

| Workspace | Files | Lines | Non-blank code |
|---|---:|---:|---:|
| `apps/api/src` | 96 | 24,260 | ~15,400 |
| `packages/adapters/src` | 29 | 3,001 | ~1,900 |
| `packages/types/src` | 2 | 610 | ~390 |
| `packages/utils/src` | 7 | 290 | ~180 |
| **Backend total** | **134** | **28,161** | **~17,900** |
| `apps/api/tests` + `apps/web/tests` | 17 | 1,818 | ~1,150 |
| `apps/web/src` (out of scope) | 142 | 31,663 | — |

Comment density across the backend is **27.8%**. That is not padding — it is
where the invariants live. Any port that drops it drops the specification.

### 2.3 Surface to preserve

- 42 route mounts, 39 route files, 51 services, 3 middleware
- 30 Prisma models
- 12 providers, 4 protocol envelopes (OpenAI Chat / Responses / Anthropic /
  Gemini) plus Ollama NDJSON
- 15 upstream streaming call sites

---

## 3. Where the time actually goes

Per request, decomposed:

| Stage | Cost | Changed by a Rust rewrite? |
|---|---|---|
| `requireCaller` — `gatewayKey.findFirst` + `user.findUnique` (`protocol-auth.ts:177`, `:529`) | 1–2 DB round trips, ~0.5–1 ms each | **No** |
| Routing — `tenantScope` → `capableAccounts` → policy | 1–2 more DB round trips | **No** |
| Upstream TTFT (providers) | ~1,800 ms (measured, recorded in `AGENTS.md`) | **No** |
| Gateway CPU — body parse, per-chunk envelope `JSON.stringify`, framing | ~2–5 ms total per request | Yes → ~1–2 ms |

The gateway's own CPU is **0.1% of TTFT and ~0.005% of a 30 s generation**.

Consequence: a Rust rewrite optimises the only part of the request that is
already negligible, and cannot touch the two parts that dominate. This is a
proxy server; the proxy is not the bottleneck.

### 3.1 The one honest case for Rust

| Property | Bun (this app) | Rust (tokio/axum) | Matters when |
|---|---|---|---|
| RSS per replica | 78 MiB measured | 15–30 MiB | You run dozens of replicas |
| Per open SSE stream | JSC heap-backed `ReadableStream` | few KiB `Task` | 1,000s of concurrent streams |
| P99 under CPU saturation | GC pauses | none | You are actually at the CPU ceiling |
| Cold start | ~200 ms + Prisma client init | ~5 ms | Scale-to-zero, per-tenant instances |

At **0.01% CPU**, none of these are currently binding. Phase 0 exists to find
out whether that changes under real concurrent streaming load.

---

## 4. Effort model

Throughput assumption for a senior engineer who knows both this codebase and
Rust: **100–150 lines of TS-equivalent code per person-day** for faithful,
tested porting. Mechanical mapping is faster; auth, streaming and provider
quirks are much slower.

Rust grows lines relative to TypeScript on this kind of code by **1.2–1.5×**
(serde structs, explicit error enums, async plumbing), so the target is
**~25,000 lines of Rust** plus tests.

| # | Module | Code lines | Person-weeks | Why it costs what it costs |
|---|---|---:|---:|---|
| 1 | Framework skeleton: axum, tower stack, pool, graceful shutdown, admission | 2,000 | 3 | The admission slot must wrap the **outermost response body**, not be a middleware — the same constraint that forced `withAdmission` around `app.fetch` here. A tower layer plus a body wrapper, and the slot must be held until the *stream* ends |
| 2 | Auth, permissions, sessions, 2FA, OIDC | 2,300 | 6 | Highest risk per line. PKCE on a confidential client, JWKS by `kid` with the `RS\|PS\|ES\d{3}` allow-list, TOTP over the **counter** with a ±1 window and no early exit, revocation checked inside `verifyToken` |
| 3 | Adapters, router, streaming normalisation | 3,200 | 7 | 12 providers with hand-discovered quirks: Codex flat tool shape, `client_version` as a required *query* param, Gemini's pre-completed `functionCall`, Copilot's per-request token mint. 4 envelopes must be byte-identical; incremental SSE JSON parsing is fiddly |
| 4 | Protocol entry points (chat / anthropic / responses / gemini / ollama) | 1,900 | 4 | Envelope fidelity is the whole job. One mislabelled 429 tells clients to discard a working key |
| 5 | Dashboard CRUD routes | 5,600 | 6 | Mostly mapping. Fastest lines in the project |
| 6 | Feature systems: MCP, python sandbox, web search, attachments, prompt cache, personalization, cron, lease, legal | 2,900 | 5 | `unpdf` and `mammoth` have **no equal in Rust**; PDF text extraction is workable (`pdf-extract`), DOCX is a genuine downgrade (magic-byte sniffing → OOXML parse → paragraph join) |
| 7 | Data layer: 30 models → sqlx, migration workflow replacement | — | 3 | `prisma db push` is part of the deploy story and must be replaced. `DbNull` vs `JsonNull` becomes explicit `Option<Option<T>>`; two camelCase columns with no `@map` |
| 8 | Tests and live verification | 1,150 | 3 | Existing tests deliberately avoid DB/network; equivalent coverage has to be built, and every `FEATURES.md` entry needs re-proving on the real stack |
| | **Total** | **~17,900** | **37** | ≈ 8.5 person-months |

Apply a **×1.35 reality factor** for parity slips (invariants rediscovered
mid-port, provider behaviour that only shows up live).

Add **+15–20%** because §6 mandates modularisation *during* the port — smaller
files, explicit seams, documented contracts. That is not overhead you can skip:
the split is what makes the port reviewable at all.

### 4.1 Calendar

| Team | To feature parity | Plus live re-verification | Practical note |
|---|---|---|---|
| 1 senior Rust engineer | 9–12 months | +2 months | High risk of losing invariants; no reviewer for the subtle parts |
| 2 engineers | 6–7 months | +2 months | Serial bottleneck: streaming core then everything else |
| **3 engineers (2 Rust + 1 domain)** | **4.5–6 months** | **+1.5–2 months** | Recommended shape if this is ever done |
| 6 engineers | ~5 months | +2 months | Worse than 3 — auth, streaming and routing are serial and everything depends on them |

Parallelism does not scale past three people on this codebase.

---

## 5. Phase 0 — the gate (2 days, do this first)

No Rust work is authorised until this returns numbers.

1. **Load harness.** 500 concurrent SSE streams through the real stack
   (`oha -c 500 -z 60s` against `/v1/chat/completions` with a stub provider, or
   a loopback adapter that emits a fixed 800-chunk reply at a realistic rate).
2. **Capture**: API container `CPU%`, RSS per replica, RSS delta per open
   stream, P50/P99 TTFT, P99 total, `events/sec` through the framing path.
3. **Decompose**: run the same load with `recordRequest` stubbed out, then with
   auth stubbed out, to attribute CPU between framing, DB and auth.

**Exit criteria**

- If API CPU stays **< 30%** at the target concurrency → **stop here**. Port
  nothing. Do §8 instead and record the numbers in `FEATURES.md`.
- If CPU saturates **and** §8's optimisations do not recover headroom → proceed
  to Phase 1 with the measured hot function named explicitly.

---

## 6. Modularity mandate

The single most valuable thing in this document. It applies **whether or not**
the Rust port happens — the current backend violates it in 35 files and 21
functions.

It is enforced, not merely stated: `bun run check:budget`
(`scripts/check-code-budget.ts`) fails a build on any *new* over-budget file, on
any growth of an *existing* one, and on any new file over 60 lines without a
header docblock. Full rules in [`code-conventions.md`](./code-conventions.md).

### 6.1 Hard budgets

| Rule | Limit | Rationale |
|---|---|---|
| Non-blank lines per file | **300** (hard ceiling, allowlisted debt only shrinks) | A file you can hold in one screen of context |
| Lines per function | **80** | Beyond this the reader cannot verify the exit paths |
| Params per function | **4**, else a named options object | Positional booleans become invisible at call sites |
| Nesting depth | **3** levels | Deeper needs an early return or an extracted function |
| File header docblock | Required above **60** lines | States what the file owns and what it must not do |
| One exported concern per file | — | `routes/x.ts` owning both parsing and framing is two files |

### 6.2 Directory shape (the rule, not just the example)

```
<concern>/
  index.ts          # composition + re-export only, no logic
  <verb>-<noun>.ts  # ONE concern each
  types.ts          # only when the types are shared by 3+ siblings
```

A directory is allowed to be one file (`redis.ts`). A file is not allowed to be
a directory's worth of concerns.

### 6.3 Current debt and the target split

Measured. 35 files exceed 300 non-blank lines; 21 functions exceed 80 lines; 82
files over 60 lines carry no header docblock. Top offenders and their concrete
target shape:

| File | Now | Target split |
|---|---:|---|
| `services/provider.ts` | 1163 | `provider/index.ts` (composition) · `stream-once.ts` · `routing-policy.ts` (`applyRoutingPolicyWithNative`, `filterAllowedConnections`) · `capable-accounts.ts` (+`tenantScope`) · `alias-resolve.ts` · `gateway-guards.ts` (budget/rate/model/schedule/concurrency) · `usage-normalize.ts` |
| `routes/chat.ts` | 809 | `chat/handler.ts` · `chat/envelope.ts` (OpenAI chunk framing) · `chat/attachments.ts` (ingest + vision plan) · `chat/tool-loop.ts` |
| `middleware/protocol-auth.ts` | 732 | `protocol-auth/index.ts` · `caller.ts` (key resolution) · `policy.ts` (per-key policy enforcement) · `session.ts` (JWT path) · `permissions.ts` (role resolution parity with `authMiddleware`) |
| `routes/providers.ts` | 710 | `providers/index.ts` · `providers/crud.ts` · `providers/models-list.ts` · `providers/discovery.ts` (`fetchModelsFromProvider`, 204 lines today) |
| `services/quota.ts` | 700 | `quota/index.ts` · `quota/providers/<name>.ts` (one file per quota source) · `quota/types.ts` |
| `routes/conversations.ts` | 759 | `conversations/index.ts` · `conversations/crud.ts` · `conversations/folders.ts` · `conversations/messages.ts` · `conversations/search.ts` |
| `routes/anthropic.ts` | 571 | `anthropic/handler.ts` · `anthropic/envelope.ts` · `anthropic/stream.ts` |
| `providers/codex/adapter.ts` | 546 | `codex/adapter.ts` · `codex/body.ts` (flat tool shape) · `codex/stream.ts` · `codex/session.ts` |
| `routes/users-admin.ts` | 499 | `users-admin/index.ts` · `users-admin/crud.ts` · `users-admin/roles.ts` · `users-admin/guards.ts` (`LAST_ADMIN`, `SELF_DELETE`) |
| `services/instance-settings.ts` | 456 | `instance-settings/registry.ts` · `instance-settings/validate.ts` · `instance-settings/snapshot.ts` |
| `routes/responses.ts` / `gemini.ts` / `ollama.ts` | 441 / 396 / 336 | each → `handler.ts` + `envelope.ts` + `stream.ts` |
| `services/gateway-limits.ts` | 399 | `gateway-limits/admission.ts` · `gateway-limits/body-cap.ts` · `gateway-limits/slot.ts` |

Two functions carry outsized risk and should be split on behaviour boundaries,
not line count:

- `requireCaller` (279 lines) — split into *resolve caller* → *enforce key
  policy* → *resolve permissions*. The policy stage must still run **before**
  the role lookup; that ordering is the invariant, and the split makes it
  visible instead of buried.
- `chatStream` (274 lines) — split into *prepare* (alias, cache, guards) →
  *run upstream* → *normalise events*. Branch on `stream` before touching the
  provider stays in `prepare`.

### 6.4 Rust crate layout (if Phase 1 happens)

The budget rules map cleanly onto Rust's module system — one `mod` per concern,
which is why the port is a good opportunity to fix the debt rather than
transplant it.

```
crates/
  wp-types/       DTOs, permission catalog          (from packages/types)
  wp-core/        crypto, logger, rate limiter, validators   (from packages/utils)
  wp-db/          sqlx models + queries + migrations
  wp-auth/        jwt, sessions, totp, oidc, permissions
  wp-adapters/    provider specs, adapters, router
  wp-stream/      StreamEvent, SSE + NDJSON framing, guarded writer
  wp-proto/       the five protocol surfaces, one module each
  wp-features/    mcp, sandbox, search, attachments, cache, personalization, cron
  wp-api/         axum wiring, tower layers, controllers
  wp-cli/
```

Enforce the same 300-line ceiling per `.rs` file. A Rust file over 300 lines is
almost always two modules.

---

## 7. Comment and documentation contract

The current backend's comment density (27.8%) is why the invariants survived.
A port that drops it is a rewrite of the code and a deletion of the spec. The
full contract lives in [`code-conventions.md`](./code-conventions.md); the
requirements that bind this plan:

1. **File header docblock** on every file above 60 non-blank lines: what it
   owns, what it explicitly does not own, and the invariants it protects.
   Standardise on a `/** ... */` block as the first thing in the file.
2. **Every exported symbol documented**, with three things: the contract, the
   failure modes, and any ordering requirement between calls.
3. **Invariants documented at the site that can break them**, not in a central
   document. The proven pattern in this repo is `stream-response.ts`: the
   comment sits beside the `enqueue` it protects.
4. **Units and reasons on constants.** `QUARANTINE_MS = 120_000` is a fact;
   "120 s, chosen because a provider 500-storm clears in under two minutes" is
   knowledge.
5. **`TRAP:` prefix** for the failure modes this repo keeps rediscovering
   (`DbNull` vs `JsonNull`, the two camelCase columns, route order beating
   specificity, the `CONNECTION` header on SSE). Greppable, so the next person
   finds all of them in one pass.
6. **No changelog comments, no commented-out code.** Git holds both.
7. **In Rust, make it mechanical**: `#![deny(missing_docs)]` on every public
   crate, `//!` module docs, `///` item docs. The requirement stops being
   honour-system — the compiler refuses the merge.

This is the one place a Rust port is genuinely better than the status quo:
comments become a build error, not a review note.

---

## 8. The two-week alternative (recommended)

If the goal is "efficient as possible", this captures everything observable,
for ~8% of the rewrite cost.

| # | Change | Effort | Expected gain |
|---|---|---|---|
| 1 | **Byte-level SSE framing.** Stop re-`JSON.stringify`ing the envelope per chunk; write the frame bytes directly. Already listed as deferred in `AGENTS.md` | 1 week | Cuts the framing allocation path (the only CPU the gateway actually owns) |
| 2 | **Move CPU-heavy work to a Bun Worker.** Also already deferred | 1 week | Removes jitter from the hot loop without adding a network hop |
| 3 | **Take Prisma off the request hot path.** Permissions resolved per request from DB is a deliberate security choice; add a TTL-bounded cache with explicit invalidation on role/permission write. Same for `gatewayKey` lookup | 2–3 weeks | The **only** change that improves TTFT. Removes 2–4 round trips per request |
| 4 | **Re-measure** with the Phase 0 harness and record in `FEATURES.md` | 1 day | Proves the gain instead of asserting it |

Items 1–2 are latency-neutral but reduce CPU per request; item 3 is the one that
moves a user-visible number.

---

## 9. If you must have Rust: the slice

If Phase 0 shows real CPU saturation, do **not** port the backend. Port one
slice:

**Candidate:** `wp-stream` + `wp-proto` — the stateless path from
`StreamEvent` to protocol frames. It is the only place the gateway spends CPU
that nobody else can optimise, it has no database dependency, and it can sit
behind nginx in front of `api` for the streaming endpoints only.

| Property | Value |
|---|---|
| Effort | ~3 weeks |
| Share of the rewrite's benefit | ~80% of the CPU, ~0% of the DB latency |
| Cost | One extra network hop; a second artifact to deploy and version |
| Risk | Low — stateless, and the TS path stays as the fallback until proven |

Rejected: extracting auth into Rust first. It is the most security-critical,
least CPU-bound part of the service — you would pay the highest review cost for
the smallest gain.

---

## 10. Definition of done, per module

A ported module is done when all five hold:

1. `cargo clippy -- -D warnings` clean, `cargo test` green.
2. The **invariants** from this file's counterpart in `AGENTS.md` are covered by
   a test that fails when the invariant is broken — not just a happy-path test.
3. The file obeys §6 budgets, and carries the §7 header docblock.
4. A live check in `FEATURES.md`: a request that behaves identically, a row that
   still appears, a header that is still absent.
5. The TS implementation is deleted in the **same** change. A parallel
   implementation that nobody removed is how two sources of truth ship.

---

## 11. Risk register

| Risk | Impact | Mitigation |
|---|---|---|
| Invariants lost in translation | Silent behaviour change, the repo's known bug class | Port one module at a time; require an invariant test per module (§10.2) |
| DOCX attachment support degrades | Feature loss (`mammoth` has no Rust equal) | Port last; accept a documented downgrade or keep attachments in TS |
| Provider quirks rediscovered live | 1–3 weeks each, unbounded | Freeze the provider set for the duration; no new providers during the port |
| Two sources of truth during transition | Divergence, double fixes | One module in flight per team member; delete TS in the same change |
| Prisma workflow loss (`db push`, `prices:sync`) | Deploy and ops regression | Build the replacement migration + seed tooling in §4.7 *before* porting routes |
| Effort underestimated | 1.35× factor is an average, not a ceiling | Re-estimate after §4.1 and §4.3 land |

---

## 12. Alternatives considered

| Option | Verdict |
|---|---|
| Port the whole backend to Rust | Rejected at current load. 37 person-weeks for no measurable latency gain |
| Port auth + adapters only | Rejected. Most review cost, least CPU benefit |
| Rust sidecar for streaming only | Accepted as the fallback (§9) if Phase 0 saturates |
| Go instead of Rust | Same asymptotics, cheaper port (~60% of the effort), worse per-stream memory than Rust. Only relevant if the real goal is "leave the JS runtime", not "be efficient" |
| Stay on Bun, do §8 | **Recommended** |
| Do nothing | Defensible. 78 MiB and 0.01% CPU is not a problem to solve |

---

## Appendix A — how these numbers were produced

```powershell
# per-workspace volume
Get-ChildItem apps/api/src -Recurse -File -Include *.ts,*.tsx |
  ForEach-Object { (Get-Content $_.FullName | Measure-Object -Line).Lines } |
  Measure-Object -Sum

# comment density (backend, excluding tests)
# → 30,838 total lines, 8,564 comment (27.8%), 2,677 blank, 19,597 code

# live footprint
docker stats --no-stream

# budget violations
bun run check:budget
```

Re-run these after §8 and paste the deltas into `FEATURES.md`. The estimate is
only as good as the baseline it was measured against.
