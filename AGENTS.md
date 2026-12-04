# Waypoint — LLM Gateway

Self-hosted multi-provider LLM gateway + dashboard. One normalized core (`ChatRequest`/`ChatResponse` via `providerService.chat`) behind five protocol surfaces, plus accounts, routing, pricing, budgets, MCP, a python sandbox and an agent tool loop. Bun workspaces throughout.

**Read this first**

- **The runtime is the Docker stack** (`localhost:3000` nginx, api container `:3001`). `console`/`api` serve **built** images with no HMR, so a source edit is invisible until that image is rebuilt (`docker compose up -d --build console`). Vite on 5173 is a different origin; never report a UI change as visible before the rebuild.
- **`FEATURES.md`** (repo root, ~1800 lines) is the evidence log: per-feature live verification, dated decisions, the scope-cut table. This file holds invariants and navigation; that file holds proof.
- **`docs/`** holds planning, not proof: `rust-backend-migration-plan.md` (the Rust decision study, effort model, phase gates and the modularity mandate), `code-conventions.md` (file/function line budgets + the comment contract), `rust-porting-guide.md` (binding rules for the Rust port), `rust-port-status.md` (crate-by-crate state), `rust-port-findings.md` (bugs found in this TS codebase while porting it) and `rust-deploy.md` (running the port as the `api` service on this Docker stack). The budgets are enforced by `bun run check:budget` — new files obey them, allowlisted debt may only shrink.
- **`crates/` is the Rust port** (`cargo test --workspace`, 1,145 tests, offline). It is a separate toolchain and does **not** run under `bun run verify`; two toolchains in one CI gate is a decision nobody has made. `docs/rust-port-status.md` is the state of truth. Two gates guard it and neither is part of `bun run verify`: `cargo clippy --workspace --all-targets -- -D warnings` (the flag is the gate: a bare `cargo clippy` prints the same lints and exits 0) and `bun run check:crates` (300 non-blank lines per `.rs` file, 80 per function, and every file opens with `//!`).
- **Lint is `tsc --noEmit` only** (no ESLint/Prettier/Biome). Tests are `bun test` and must need no DB, network, credential or Docker.
- **A control with no reader is this repo's recurring bug class.** Five gateway-key policy switches, an auto-sync toggle and a per-model switch were stored, rendered and read by nothing. Wire the reader before adding a switch; grep for it before trusting one.

## 1. Workspaces & commands

| Package | Dir | Role |
|---|---|---|
| `@waypoint/api` | `apps/api/` | Hono API + schedulers (dev 3002, container 3001) |
| `@waypoint/web` | `apps/web/` | React 19 + Vite + Tailwind + shadcn (dev 5173, nginx 3000) |
| `@waypoint/cli` | `apps/cli/` | Commander CLI `waypoint`: login, providers, accounts, chat, status |
| `@waypoint/adapters` | `packages/adapters/` | provider specs, adapters, router, oauth, token counter |
| `@waypoint/types` | `packages/types/` | shared interfaces + `permissions.ts` (permission catalog) |
| `@waypoint/utils` | `packages/utils/` | encryption, logger, rate limiter, error handler, backoff, validators |

```sh
bun run dev | dev:api | dev:web   # dev servers, NOT the app under review
bun run lint    # tsc --noEmit in every workspace; bun run test; bun run verify = both
bunx prisma generate   # required before dev; client is never committed
bun run db:push | db:migrate | db:seed | prices:sync
docker compose up -d --build   # the real stack; -f docker-compose.scale.yml for N replicas
```

Ports: console **3000**, chat **3100**, api 3001 (`expose` only), postgres 5432, redis 6379, oauth 3001+1455, searxng, cap, sandbox-python (no published port), pgbouncer (opt-in `--profile pooling`).

## 2. Where things live

| Concern | Path |
|---|---|
| Route mounts, startup order, health | `apps/api/src/index.ts` |
| Protocol auth + caller policy | `apps/api/src/middleware/protocol-auth.ts` |
| Dashboard JWT auth | `apps/api/src/middleware/auth.ts` |
| Request path, routing, tool loop, logging | `apps/api/src/services/provider.ts` |
| Provider registry (single source) | `packages/adapters/src/providers/index.ts` + `provider-spec.ts` |
| Model catalog (one builder, all surfaces) | `services/model-catalog.ts` |
| Pricing / models.dev snapshot | `services/pricing.ts`, `services/prices-scheduler.ts` |
| Instance settings registry | `services/instance-settings.ts` |
| Admission, rate limits, concurrency | `services/gateway-limits.ts`, `services/gateway-rate-limit.ts` |
| SSE framing + dead-stream guard | `services/stream-response.ts` |
| Error envelopes (all protocols) | `services/protocol-errors.ts` |
| MCP transport / agent loop | `services/mcp.ts`, `services/mcp-agent.ts` |
| Python sandbox bridge / container | `services/python-sandbox.ts`, `docker/sandbox-python/` |
| Prompt assembly (person blocks) | `services/prompt-personalization.ts` |
| Shells, routes, pages | `apps/web/src/{console-app,chat-app}.tsx` (entry points: `console.tsx`, `chat.tsx`), `boot.tsx`, `components/{console-layout,Layout}.tsx`, `pages/` |
| Axios + refresh interceptor | `apps/web/src/lib/api.ts` |

Grep these symbols: `requireCaller`, `callerOf`, `tenantScope`, `applyRoutingPolicyWithNative`, `capableAccounts`, `orderAccounts`, `chatStream`, `streamOnce`, `guardedController`, `recordRequest`, `buildModelCatalog`, `cacheKeyFor`, `aliasIndex`, `personalPrompt`, `runToolCalls`, `auditMutations`, `withAdmission`.

## 3. Data model (Prisma, 30 models, no enums)

| Model | Notes |
|---|---|
| `User` | `email @unique`; `passwordHash` NOT NULL (`sso:<random>` for SSO); `roleId`, `tenantId` (null = instance-level), JSON `budget`/`rateLimits`/`twoFactorBackupCodes` |
| `Session` | one row per login; trim keeps the newest 50 **revoked** rows only; swept 6h; `lastUsedAt` touched at most every 5 min |
| `Role` | `name @unique`, `permissions String[]`, `system` (editable, not deletable); seeded viewer/operator/admin |
| `Account` | credential pool; `createdByUserId` (provenance only), `tenantId`, `priority`, `models String[]`, `orgId`, `sessionCookie`, `tokenExpiresAt` (Unix **seconds**) |
| `GatewayKey` | `keyHash @unique` = **SHA-256 hex** (the schema comment still says bcrypt), `prefix`, `rateLimits`, `budget`, `allowedModels`, `allowedConnections`, `schedule`, `maxSessions`, `noLog`, `mcpDefault`, `configManage`, `previousKeyHash/Prefix/ExpiresAt` |
| `Request` | usage source of truth; `statusCode`, `outcome`, `ttftMs`, `unpriced`, `upstreamAttempts`, attribution columns; `gatewayKeyId` is a **soft reference** (no FK) so deleting a key does not rewrite history; `timestamp` camelCase **without @map**; 4 indexes |
| `RequestBody` | replay payload, 1:1 with `Request`, cascade delete |
| `ModelPrice` | `(provider, model)` unique; USD per 1M tokens; `config` JSON; `source`; `syncedAt` camelCase **without @map** |
| `DisabledModel` | `(provider, model)` unique; disable **markers**, not an enable list |
| `ProviderConfig` | `@@unique([userId, provider])` so a write is an upsert; JSON `customHeaders` |
| `SystemSetting` | `key @id`, `value Json`: instance settings, legal documents, routing blob, aliases, instance cap |
| `AuditLog` | `actorEmail` denormalised (deleting a user must not erase the trail), target, action, `changes Json?`, `via`, `coarse` |
| `Conversation` / `ConversationFolder` / `ConversationMessage` / `SavedPrompt` | `folderId` FK **onDelete: SetNull**; folder `@@unique([userId,name])`; message `segments`/`attachments` JSON |
| `Memory`, `KnowledgeEntry`, `Skill`, `QuickAnswer`, `UserPersonalization` | user text is AES-256-GCM ciphertext; `Skill @@unique([userId,slug])`, `QuickAnswer @@unique([userId,command])` |
| `ScheduledTask` | `schedule` + `nextRunAt`; the row **is** the schedule |
| `McpServer` | `slug @unique` (the public path); `enabled` vs `invocable` are separate; `status` NULL = never checked |
| `Webhook` | `events String[]` (empty = all), HMAC `secret`, `lastStatus Int?` |
| `PromptCacheEntry` | `key @unique` = sha256 of the normalized request; `hits`, `savedUsd` |
| `Tenant` | `slug @unique`; named pool of accounts, **not** a security boundary |
| `OidcState`, `LoginTicket` | DB-backed so SSO survives landing on another replica; `codeVerifier`/`nonce` never leave the server |
| `UserSettings`, `HealthCheck` | per-user prefs (`settings Json`); 90-day uptime history, throttled writes, pruned |

## 4. API surface

| Prefix | Routers | Guard |
|---|---|---|
| `/auth` | `auth`, `oidc` | public (setup/captcha/register/login/refresh/oidc) |
| `/account` | `account` | JWT, **no permission gate** (a viewer must change their own password) |
| `/accounts`, `/providers`, `/oauth`, `/quota`, `/models`, `/prices` | admin | JWT + `accounts.*`/`models.*`/`prices.sync` |
| `/users` | `users-admin` | `users.view`/`users.manage`/`roles.manage` |
| `/tenants` | `tenants` | `usage.view` / `settings.manage` / `users.manage` / `accounts.manage` |
| `/settings` | `settings` | JWT, no permission (own preferences; `PUT` replaces, `PATCH` merges) |
| `/settings/instance` | `instance-settings` | `usage.view` / `settings.manage` |
| `/settings/legal` | `legal` admin | `usage.view` / `settings.manage` |
| `/legal` | `legal` public | **none, by design** |
| `/conversations` | `conversations` | JWT |
| `/personalization`, `/memories`, `/knowledge`, `/skills`, `/quick-answers`, `/scheduled-tasks` | each | JWT |
| `/mcp` | `mcp` | public `/:slug`; CRUD `mcp.view`/`mcp.manage` |
| `/cache`, `/requests` | `cache`, `replay` | `usage.view` / `settings.manage` |
| `/tokens` | `tokens` analytics, `billing` export | `usage.view` (+`usage.viewAll`) |
| `/budgets`, `/system` | `budgets`, `routing`, `aliases` | `usage.view` / `settings.manage`; `/system/capabilities` JWT only |
| `/webhooks`, `/audit` | `webhooks`, `audit` | `settings.manage` |
| `/config`, `/v1/config` | `provider-config` | JWT / key with `configManage`; `may(c,"providers.manage")` in the handler |
| `/v1` | `chat`, `models`, `anthropic`, `responses`, `gateway-keys` | protocol auth |
| `/v1beta` | `gemini` | `x-goog-api-key` / `?key=` |
| `/api` | `ollama` | Bearer |

Middleware order: `honoLogger` → `cors` → **`auditMutations()`**, registered once in front of every route so a new router cannot be added without it.

Health: **`/healthz`** is liveness only (no DB, counters + `replica`, never ids — it is unauthenticated); **`/health`** is the public page and reports **four** services — `api`, `database`, `console`, `chat` — each with its own 90-day history, behind one throttled sample + prune. The page probes fetch **`http://console:80`** and **`http://chat:80/chat`** (`WEB_ORIGIN` / `CHAT_WEB_ORIGIN`), not `console:3000`: 3000 is the host-side publication (`"3000:80"`) and nothing listens on it inside the network, so a probe against it is refused and every sample stores `unknown`. Two origins means two probes, or a dead chat container reads as `console: ok`.

| Protocol | Endpoints | Auth | Errors | Stream |
|---|---|---|---|---|
| OpenAI Chat | `POST /v1/chat/completions` | Bearer key **or** JWT | `{error:{message,type,param,code}}` | SSE, ends `data: [DONE]` |
| OpenAI Responses | `POST /v1/responses` | Bearer | `{error:{…}}` | `response.created` → `output_text.delta` → `completed` |
| Anthropic Messages | `POST /v1/messages`, `/count_tokens` | `x-api-key` | `{type:"error"}` | `message_start` → `content_block_*` → `message_delta` → `message_stop` |
| Gemini native | `GET /v1beta/models` (**public**), `POST /v1beta/models/:rest{.+}` | `x-goog-api-key` / `?key=` | `{error:{code,message,status}}` | SSE |
| Ollama | `GET /api/version\|tags\|ps`, `POST /api/show` (**public**), `POST /api/chat\|generate` | Bearer (chat/generate only) | `{error:"…"}` | **NDJSON, never SSE** |
| Models listing | `GET /v1/models` | **none, by design** | | |

Gemini routing: Hono will not expose a param spanning an escaped `:method` suffix and dispatches to the **first** matching pattern, so one wildcard handler captures the segment, splits on `:` and branches on the method.

## 5. Providers — a spec registry, not twelve edit sites

`packages/adapters/src/providers/index.ts` is the ONE registration point. Each `providers/<name>/provider.ts` exports a `ProviderSpec` (id, label, `modelsDevId`, credential kind, default endpoint, endpoint presets, models URL, discovery kind, quota source, capabilities, `create()`). Catalogue, pricing map, discovery request, quota exemption and adapter registration are all derived from it. **Adding a provider = one folder + one line** (it used to mean editing twelve places across three packages).

| id | cred | default endpoint | tools | vision | notes |
|---|---|---|---|---|---|
| `openai` | api_key | `api.openai.com/v1` | ✓ | ✓ | stream usage |
| `anthropic` | api_key | `api.anthropic.com/v1` | ✓ | ✓ | `x-api-key` + pinned `anthropic-version` |
| `google` | api_key | `generativelanguage.googleapis.com/v1beta/interactions` | ✗ | ✓ | key in query; no `functionDeclarations` built |
| `groq` | api_key | `api.groq.com/openai/v1` | ✗ | ✓ | small models reject `tools` outright |
| `deepseek` | api_key | `api.deepseek.com/v1` | ✓ | ✓ | endpoint presets `api`/`web` are **sentinels**, not URLs |
| `deepseek_web` | api_key | `chat.deepseek.com/api/v0` | ✗ | ✗ | undocumented web API; `modelsDevId: null` → always unpriced |
| `mistral` | api_key | `api.mistral.ai/v1` | ✗ | ✗ | no `stream_options`; 46 listed vs 35 in models.dev |
| `github_copilot` | oauth | `api.githubcopilot.com` | ✗ | ✗ | Copilot token minted per request from the GitHub token |
| `codex` | oauth | `chatgpt.com/backend-api/codex` | ✓ | ✓ | **OpenAI Codex, not a GitHub product**; Responses API, SSE only |
| `xiaomi_mimo` | api_key | `api.xiaomi.com/v1` (presets on `api.xiaomimimo.com`) | ✗ | ✓ | adapter fallback kept so existing accounts do not move |
| `opencode_zen` | api_key | `opencode.ai/zen/v1` | ✓ | ✓ | pay-as-you-go credit, no meter |
| `opencode_go` | api_key | `opencode.ai/zen/go/v1` | ✓ | ✓ | only OpenCode endpoint with a remaining-allowance meter |

Credential **flows** stay in code (`routes/oauth.ts`, `services/codex-loopback.ts`): GitHub device flow for Copilot, ChatGPT PKCE with a loopback callback on port 1455 for Codex. Expressing those as data would be inventing a config language with two users.

## 6. The request path

```
route → requireCaller(protocol) → [budget → rate limit → allowedModels → schedule → concurrency]
      → alias → prompt cache → tenantScope + capableAccounts + routing policy
      → adapter.chat/chatStream → StreamEvent* → recordRequest → protocol envelope
```

- **`requireCaller`** accepts a `GatewayKey` **or** a dashboard JWT, sets `userId`/`role`/`permissions`/`mcpDefault`, and enforces per-key policy **before** the role lookup (a throttled request must not spend a DB round trip). It must resolve permissions exactly as `authMiddleware` does: it once set `userId` but left `permissions` empty, which denied every key-authenticated request and made the MCP gate inert rather than restricted.
- **Alias** (`aliasIndex()`, 10s TTL) **replaces** the model id, so capability narrowing, pricing, native-provider lookup and the `requests` row all see the real id.
- **Prompt cache** (`cacheKeyFor`) only for an **explicit** `temperature: 0`, never for `mcp`/`mcpServers`/`webSearch`. A hit logs `outcome: "cache_hit"`, zero tokens, zero cost, `ttftMs: 0`.
- **Routing**: `tenantScope` → `capableAccounts` → `applyRoutingPolicyWithNative` → `orderAccounts`. `capableAccounts` narrows the pool to accounts whose synced `models` contains the id, falling back to the full pool when nothing claims it. Without it a request paid for every wrong provider first: measured codex 400 → opencode_zen 403 → mistral 400 → groq 404, with `maxRetries: 2` and 500/1000ms backoff = **~10s before the working provider was contacted**; since that delay precedes the stream opening it presents as "thinking only appears when the reply is done". TTFT 11.2s → ~1.8s.
- **Streaming** yields `StreamEvent`s (`text`, `reasoning`, `tool_call`, `usage`, `done`); `chatStream` emits exactly one authoritative `done` and swallows the adapter's own. `ttft_ms` is stamped on the first non-empty text delta and left NULL on the buffered fallback, so it is the only proof a provider actually streamed.
- **`recordRequest(caller, entry)`** is the single writer, so failure and abort paths cannot leak a row the success path suppresses.

**Routing invariants**

- **Never "fix" a slow route by hoisting capable accounts to the front.** `orderAccounts` under `round_robin` rotates by a cursor, so a hoisted account lands at the BACK on most calls. Filtering is rotation-invariant; ordering is not. Verify timing with **several consecutive requests**, not one.
- **`allowedConnections` is a filter, never a reorder**, and an emptied pool is **403 `connection_not_allowed`**, never silently widened (widening is what made the control decorative).
- **`autoResolve` is expressed as `Account.priority` levels**, not array order, because the router rotates within a group and destroys array order. It fires only when the pool holds both a native and a non-native provider.
- **`priority` is opt-in; the default is `round_robin`.** Real data is mixed (dialog-edited accounts carry `priority: 1` from a field default, untouched ones `0`), so defaulting to `priority` would have quietly reordered production traffic. Making something configurable must not change what it does.
- **A provider-named task routes only through that provider** (`allowedConnections: [provider]`, no fallback): "run this on Anthropic" must fail loudly.
- **Policy refusals are `GatewayPolicyError`**, mapped to a 4xx in the caller's own envelope and **never logged as a provider failure** (nothing was billed). On a streaming request the status is already committed, so it arrives as an SSE error frame.

**Streaming invariants**

- **Branch on `stream` BEFORE calling the provider.** Two routes awaited a full buffered `chat()` then discarded it on the streaming path: every streamed request ran a silent full generation first ("stuck on processing"), billed upstream twice, and wrote **two `requests` rows** so Cost/Usage double-counted.
- **The buffered fallback may only run while the caller has received nothing.** `streamOnce` tracks `emitted` and rethrows; `ProviderRouter.stream` refuses to continue once a chunk was yielded. Both layers, because either alone is bypassed by the other. A mid-stream retry regenerates from the top and the caller sees the opening of the reply twice.
- **Reasoning is a first-class event and every surface must map it**, or the scratchpad is silently dropped: OpenAI `delta.reasoning_content`, Anthropic a `thinking` content block, Responses `response.reasoning_summary_text.delta` (never folded into `output_text`), Gemini `parts:[{text, thought:true}]`, Ollama `message.thinking`. A route that ignores it compiles and passes every non-reasoning test.
- **Tool-call arguments stream as partial JSON fragments** keyed by `index`; concatenate before parsing. Gemini's `functionCall` parts arrive **complete**.
- **Client disconnects stop the work on both paths.** `ChatRequest.signal` is threaded from `c.req.raw.signal` through every streaming route into the router and all 15 upstream call sites. An abort neither retries nor fails over and never quarantines an account; a cancelled buffered request records `client_abort` / **499** in ~400ms instead of running to completion.
- **`guardedController`** wraps every streaming controller: once the client is gone `enqueue` throws, and the route's own `catch` used to write an error frame to the dead stream (a server error instead of a clean end).

## 7. Auth, permissions, tenancy

- **`JWT_SECRET` has no fallback**, and the two `.env.example` placeholders are rejected: a default would be a silent total auth bypass. Resolved lazily so a missing key names the variable instead of crashing at module load.
- **Tokens**: access `{userId, sessionId?}` 24h; refresh `{userId, sessionId?, type:"refresh"}` 7d, both signed with the same secret. `refreshTokenUserId` **requires the `type` claim** — without it any leaked access token mints a fresh 24h session indefinitely. Lifetimes come from instance settings, and `expiresIn` in the response is computed from the same value.
- **Refresh re-reads the user and the session row**: a deleted user would otherwise mint valid sessions for a week, and a revoked session must not renew (or "Revoke" only hides a row until the browser refreshes). A refresh token with **no** `sessionId` claim keeps working — it predates session records, so refusing would be a bug.
- **Revocation is checked inside `verifyToken`**, so every caller inherits it, including protocol surfaces that accept a dashboard JWT. The in-process cache honours a cached **negative** past the touch interval (a false negative costs one request; re-reading for revoked ids hands an attacker read amplification).
- **Login order is captcha → password → 2FA.** Captcha first because bcrypt cost 12 is expensive (password-first lets anyone spend server CPU on unverified requests); 2FA after the password because answering "needs a code" earlier confirms which accounts have 2FA. `POST /auth/register` refuses with 403 once any user exists; the first user gets the seeded `admin` role.
- **Sessions**: `DELETE /account/sessions/:id` uses `updateMany({id, userId, revokedAt: null})` — the id travels as a JWT claim, so a plain `update` lets anyone holding an id revoke someone else's session. Not-found / not-yours / already-revoked all answer the same 404. `DELETE /account/sessions` excludes the caller's own row. Revoke does not delete the row; the trim deletes **revoked rows only** (deleting a live one signs a device out as a side effect of a login). A password change does **not** revoke sessions.
- **`hasPassword` comes from the hash prefix** (`isLocalPasswordHash`), not from non-null: SSO accounts carry `sso:<random>` in a NOT NULL column, so "has a hash" is true for exactly the accounts with no password. `POST /account/password` refuses an SSO account rather than adding a second unmanaged way in.
- **2FA**: setup mints a base32 secret and stores it **without** enabling, and is the only response that ever returns it (+ `otpauth://`). Enable requires a working code (a mis-scanned secret would lock the user out of the account they are configuring) and regenerates ten backup codes; disable requires a code **or** a backup code and clears secret + codes (`DbNull`), because a disabled account holding a usable secret can be re-enabled by anyone who reads the column. Re-running setup overwrites the secret but leaves `twoFactorEnabled` alone. TOTP hashes the **counter** (not the timestamp), uses a +-1 step window with `timingSafeEqual` and **no early exit**; base32 is unpadded (a trailing `=` round-trips into "invalid secret").
- **Human check**: three options in the `auth.humanCheck` instance setting. `off`; **Cap**, self-hosted proof of work (not an image puzzle) from the `cap` service, which keeps its state in **db 1** of the shared `redis` (the gateway's leases and pub/sub are db 0), either `cap-local` against it or `cap-remote` against another Cap instance via `CAP_REMOTE_URL`; or **Cloudflare Turnstile**. The first-boot default follows the keys that are set, in that order. **A mode whose keys are missing is a no-op, not a locked door** (half-configured is not a security control), and `misconfigured` is how `GET /auth/captcha` says so. It returns `{enabled, provider, siteKey, apiEndpoint, assetsBase, scriptUrl, misconfigured}` and never a secret; the keys stay in env, not in `instance-settings`, which the dashboard can read. While Cap is unreachable it fails **closed** with 503 `CAPTCHA_UNAVAILABLE`.
- **Permissions are fixed in code; roles are freely customizable.** 17 keys in `packages/types/src/permissions.ts`, 3 seeded roles. `*` means "everything, including permissions added later" (without it every deployment's admin silently loses each new feature); a write rejects unknown keys. `providers.manage` is checked in code but deliberately not in the catalog.
- **Authorisation reads permissions, never role names.** `requirePermission`/`requireAnyPermission`/`may` are the only gates; `may()` for column-level gating, `requirePermission` for route-level. Permissions resolve **per request** from the DB, never from a JWT claim: a claim keeps a demoted user privileged until it expires.
- **Both read and write routes are gated**, or a narrow role could still list accounts, MCP servers and keys. The sidebar filters nav by the same keys; the filter is presentation only and every route re-checks.
- **Guards that keep access control reachable**: deleting a seeded role → 409 `SYSTEM_ROLE`; deleting a role still held → 409 `ROLE_IN_USE`; removing the wildcard from the only role that can administer roles → 409 `LAST_ROLE_ADMIN` (checked across **every** other role); demoting the last administrator → 409 `LAST_ADMIN`; deleting yourself → 409 `SELF_DELETE`. Once the first admin role is edited there is **no bootstrap path** from the UI. `ensureSystemRoles()` seeds idempotently and non-destructively, before first-run registration (a fresh DB has no roles and setup would fail on the FK).
- **SSO/OIDC** is off unless `OIDC_ISSUER` + `OIDC_CLIENT_ID` are set (no button, `POST /auth/oidc/start` 404). Auth-code + **PKCE even on a confidential client** (this gateway commonly sits behind a proxy that logs URLs). The id_token is checked against JWKS by `kid` with the algorithm allow-list `RS|PS|ES\d{3}` (this stops `alg: none` and the RS256->HS256 substitution), plus `iss`, `aud`, `azp` (a token issued to another app would otherwise work), `exp`/`iat`/`nbf` with 60s skew, and the stored `nonce` (or a captured token is replayable); the discovered `issuer` must equal the configured one. `OidcState` is DB-backed and deleted on use whether or not the rest succeeds; the login ticket is claimed with a conditional update on `usedAt`. `/oidc/start` is POST with a JSON body (a GET would put the captcha token in history, `Referer` and the access log) and the captcha gate runs **before** the outbound discovery fetch. `sanitiseRedirect` accepts only a local path (`/...`, not `//...`). The **first user role is never changed by SSO**; an existing account matches by email and keeps its password.
- **Tenancy is NOT a security boundary.** A `Tenant` is a named pool of accounts: two tenants share `requests`, `audit_logs` and the instance settings, and permissions still come from the role. `Account.tenantId = null` is shared, `User.tenantId = null` is instance-level. One `tenantScope(caller)` helper must cover buffered, streaming and every generation path, or the scope is stepped around by asking for a different shape. Membership lives on the **user**, so re-assigning someone moves every credential at once. Deleting a tenant moves members and accounts to shared (`onDelete: SetNull`) and reports how many.

## 8. Instance settings

Declared once in `services/instance-settings.ts` (type, default, bound, description, group); stored in `system_settings`; read synchronously via `setting()` / `settingMs()` / `settingNumber()` from a snapshot refreshed at boot, on write, and every 5 min. **The API and the UI are both generated from that registry** — never add a second list. Precedence: stored row > declared default; an env var seeds the default; a stored value that no longer validates falls back to the default; `updateSettings` is all-or-nothing.

| Key | Default | Bounds (validated unit) |
|---|---|---|
| `auth.accessTokenTtl` | `24h` | 3.6e6–2.592e9 **ms** |
| `auth.refreshTokenTtl` | `7d` | 8.64e7–3.1536e10 ms |
| `auth.sessionRetention` | `90d` | 0–3.1536e10 ms (0 = keep all) |
| `auth.humanCheck` | keys present at boot | one of `off`, `cap-local`, `cap-remote`, `turnstile` (a `choice`, not a free string) |
| `accounts.quarantineMs` | `120000` | 1e3–8.64e7 |
| `routing.latencyTtlMs` | `60000` | 1e3–3.6e6 |
| `gateway.maxInflight` | `0` | 0–10 000; **0 or malformed means 256**, not uncapped |
| `gateway.maxBodyMb` | `25` | 1–512; nginx enforces the same at the edge |
| `webSearch.timeoutMs` / `maxResults` | `12000` / `8` | 500–120 000 / 1–50 |
| `webhooks.expiryWindowMs` | `24h` | 6e4–6.048e8 ms |
| `oidc.metadataTtlMs` / `jwksTtlMs` / `ticketTtlMs` | `3600000` / `1800000` / `60000` | 6e4–8.64e7 / 6e4–8.64e7 / 5e3–6e5 |
| `prices.syncIntervalHours` | `24` | 0–720; `0` disables the refresh **and its outbound calls** |
| `audit.maxPending` | `1000` | 100–100 000 |

**Bounds reject, they do not clamp** (a silently capped value leaves the operator believing they set something else), and for a `duration` the bounds are in **milliseconds** — the unit validated, not the display unit. That exact mix-up declared a `720` maximum against a `24h` default and made both session lifetimes unsettable; "every declared default passes its own validation" is now a test. Deliberately **not** in the registry: protocol facts (MCP version, models.dev URL, OAuth endpoints), algorithmic constants (opaque-token scale, cache-key separator — changing them changes the meaning of stored data) and **secrets**. `routing.maxRetries` was declared then removed: it bounds what routing may ask for, a validation invariant rather than a runtime preference. Also `system_settings` but not registry settings: `legal.documents`, `legal.footer`, the instance spend cap, the routing blob, `model.aliases`.

## 9. Features

**MCP gateway.** One `McpServer` row per registration (stdio `command`/`args`/`env`, or http `url`) with a user-editable **globally unique slug** forming the public path. `POST|GET /mcp/<slug>`; dashboard CRUD at `/mcp`.
- Spec **2025-11-25**: `Accept` must include both `application/json` and `text/event-stream` (else 406); a JSON-RPC request → 200 JSON; a notification/response (no `id`) → **202 no body**; `GET /mcp/<slug>` → **405** (this gateway proxies per request and holds no server-initiated stream); unknown/disabled slug → 404.
- **The public endpoint has no auth: possession of the slug is the capability.** CRUD needs `mcp.view`/`mcp.manage`; model invocation needs `mcp.invoke`. **`enabled` and `invocable` are separate decisions** — registration makes a server reachable by external clients, not callable by a model (`invocable` defaults false).
- **stdio executes a local process with the API's privileges.** Only a DB-registered command is ever run, never one from a request path; every spawn is killed in `finally` with a 30s ceiling; `shell: true` on Windows (`npx`/`npm` are `.cmd` shims).
- Tools are namespaced `mcp__<slug>__<tool>` (double underscore because OpenAI's grammar is `^[a-zA-Z0-9_-]{1,64}$`; slugs cannot contain `__`, so parsing on the first `__` is unambiguous). Per-server listing failures are collected and skipped, never fatal.
- Health = `initialize` + `tools/list` only. Adding `tools/call` produces false reds (empty arguments fail required-field validation) and trains the operator to ignore the status. A **connection** change clears stored health; a rename or toggle must not.
- Route order is load-bearing: `/check-all`, `POST /:slug`, `GET /:slug`, `GET /`, `POST /`, `PATCH /:id`, `DELETE /:id`, `POST /:id/probe`. Hono dispatches to the first match, so `check-all` declared after `/:slug` is read as a slug named "check-all" and answered 406.

**Agent tool loop** (`services/mcp-agent.ts`). Gate: `wantsMcp = mcp === true || mcp_servers?.length || (key.mcpDefault === true && mcp !== false)`; without `mcp.invoke` → 403. `loadMcpContext` selects `enabled && invocable` servers by slug (unknown slugs dropped, not errored). Tool surface = caller tools **winning** a name collision (the client executes those), then `WEB_SEARCH_TOOL` and `PYTHON_TOOL` when requested. `streamOnce` → `partitionToolCalls` splits **gateway** calls (namespaced MCP, `web_search`, `python`) from **client** calls (forwarded untouched); the loop continues only while gateway calls remain, `MAX_MCP_ROUNDS = 5`. Calls in a turn run in parallel but results return in the model's **original order** — they are matched positionally next turn, so reordering attaches the wrong output to the wrong call. `appendToolExchange` appends one assistant message carrying `toolCalls` with **empty content**, then one `tool` message per result keyed by `toolCallId`.
- **`partitionToolCalls` must classify `web_search` and `python` as gateway calls.** Checking only the `mcp__` prefix made `web_search` a client call: nobody ran it, and the turn ended with `finish_reason: tool_calls`, zero tool results and an empty reply. `hasGatewayTools` must likewise include `wantsSearch`/`wantsPython`.

**Python sandbox.** Gateway-owned built-in tool, opt-in per request (`python: true`), **no `mcp.invoke`** — the container is the boundary, not a role check. No HTTP route: `apps/api` is a client of `PYTHON_SANDBOX_URL` (`http://sandbox-python:3988`), `POST /run`. One long-lived container runs stdlib-only `runner.py`; each run writes a fresh `/tmp/work-<uuid>/main.py` and spawns `python3 -I` with `start_new_session=True`.
- Isolation: `sandbox-internal` network `internal: true` (no egress, no sibling services); `read_only: true` + tmpfs `/tmp` 64MB noexec nosuid; `cap_drop: ALL`, `no-new-privileges`, uid 10001; 256MB RAM, 0.5 CPU, 96 pids; per-run rlimits (CPU/AS/FSIZE/NPROC) and `SIGKILL` of the whole process group at the deadline.
- Limits: code ≤128KB, body ≤160KB, timeout clamped 0.5-30s (default 10s), stdout/stderr each truncated at 16KB. The API-side fetch timeout is **35s**, deliberately longer than the container's own 30s ceiling.
- `ok = returncode == 0 and not killed`; a timeout reports `exitCode: null` + `error`, distinguishable from exit 137. **A down or unconfigured sandbox answers the model with a tool RESULT**, never a failed turn. Verified escapes closed: `urlopen` → `URLError`, `open("/etc/…","w")` → `OSError`, `sleep(60)` under a 5s budget → killed.

**Web search.** Two backends behind one interface: **SearXNG is the default** (keyless, compose service, `docker/searxng/settings.yml` exists to enable the JSON format); Firecrawl wins when `FIRECRAWL_API_KEY` is set. Injected as a tool result with numbered `[n] title / url / snippet` plus an explicit "cite as [1], [2]" instruction. **Never throws**: a backend error, missing config or zero results become `{results: [], note}`. No quota, no result cache.

**Person-shaped context** (knowledge, memories, skills, personalization, quick answers). Per-user Postgres rows; every user-authored field is **AES-256-GCM ciphertext** (`v1:<iv>:<tag>:<data>`, key from `PERSONALIZATION_KEY` or `ENCRYPTION_KEY`) so a tampered row **fails to decrypt** rather than feeding plausible garbage to a model as instructions. No key → every write answers **503 `ENCRYPTION_UNAVAILABLE`**.
- **Retrieval is keyword, never vector.** `keyword-match.ts` lowercases and collapses whitespace, then matches with a 4-char prefix allowance (`deploy` matches "deploys") and exact matching below 4 chars (`art` must not match "article"). No scoring, no fuzzy: a wrong canned answer is worse than a model call.
- **Injection is ONE joined system message, prepended in a fixed order** (profile → memory → knowledge → skills index → quick answer → skills), because providers cache on the request prefix. `personalize: false` suppresses the person blocks but **not** skills. `personalizationEnabled`: absent row = ON, failed read = OFF.
- **Scoping**: knowledge `scope: "shared"` and skills `visibility: "public"` are readable by every account but **not editable** — another user's row answers **404, not 403** (a 403 confirms it exists).
- **Quick answers with `direct: true` end the turn in the route's own envelope** with zero usage and `waypoint.provider: "quick-answer"`, and resolve **before** attachment ingestion so a canned answer never pays for file extraction or a vision call.

**Scheduled tasks, cron, leases.** The row **is** the schedule (`schedule` + `nextRunAt`); no queue. Sweep every 60s (first after 15s), `MAX_PER_SWEEP = 20`, sequential, 5 min timeout via `AbortSignal.timeout`.
- Hand-written cron: 5 fields, instance-local time, `*`, `a-b`, `a-b/n`, `*/n`, `a,b,c`; day-of-week accepts 0 or 7; **month/day names rejected**; day-of-month and day-of-week are an **OR** when both are restricted. `nextCronTime` starts at the next whole minute, so a 09:00 task created at 09:00:30 runs tomorrow.
- **A missing model is a recorded failure that still advances `nextRunAt`**, not a silent skip (otherwise it retries every minute forever).
- **Leases** (`services/lease.ts`): one Redis key per job, `SET … PX ttl NX`, renewed at half TTL via Lua compare-and-pexpire, released in `finally` via Lua compare-and-del. **Redis unreachable → nobody acquires → the job is skipped** (fail closed: a missed tick is a retry in 60s, an unlocked run is a duplicate charge). It needs its **own** ioredis client with `commandTimeout: 2000`, `enableOfflineQueue: true` and an `error` listener — `services/redis.ts` is pub/sub and never awaits, and Bun exits on an unhandled `error`. The in-process `sweeping` boolean and the lease are **both** required: one stops a slow sweep stacking, the other stops two containers paying for the same task.
- `WAYPOINT_ROLE` ∈ `api|worker|all` (default `all`): `api` serves HTTP and is replicable; `worker` owns the once-only timers. Per-replica loops (catalog sync, quarantine sync, cache sweep) stay in `api`. An unset variable must not silently remove the scheduler — the symptom is not an error, it is tasks quietly never running.

**Webhooks.** HMAC-signed JSON POST, `X-Waypoint-Signature: sha256=<hex over the raw body>`, `X-Waypoint-Event`, `User-Agent: Waypoint-Webhooks/1.0`. Five events: `request.refused`, `request.failed`, `account.quarantined`, `budget.threshold`, `credential.expiring`. Caller-level events go to that person's webhooks; **instance-level events go to every active webhook**.
- **One attempt, no retry ladder, never auto-disabled.** Auto-disabling after N failures turns alerting off exactly when things are broken; `failureCount` is shown and the operator decides. It resets on success **and** on a URL edit.
- `lastStatus: null` means **never got a response**, deliberately distinct from a real status. `events: []` means **every** type (an allowlist with no entries is the failure mode of a new webhook subscribing to nothing).
- The secret is never returned (`hasSecret` only). Dedupe is an in-process `Map` keyed `type:dedupeKey`, so N replicas can send up to N duplicates — a deliberate trade. The Test button uses a unique key per click or the second click looks broken. Delivery never touches the request path: `notify()` is fire-and-forget with a hard timeout.

**Budgets & limits.** Three independent spend scopes where the lowest wins: per key, per user, instance. Enforced in `requireCaller` on generation paths. `warn` → `X-Waypoint-Budget-Warning`; `block` → **429 `budget_exceeded` with no `Retry-After`** (every client in this ecosystem backs off on 429, and the wait is the rest of the period, so a seconds-based header would be a lie).
- **A limit of `0` is rejected** (400 `INVALID_BUDGET`): "spend nothing" and "unlimited" are both plausible, and a value with two meanings is how a cap silently does nothing. A malformed value means **no budget** (refusing every request turns a JSON typo into an outage). Cap message decimals come from the **smaller** of limit and spend; formatting them independently produced `$0.000106 of $0.000000`, a working cap reading as zero.
- Spend is cached (`BUDGET_CACHE_TTL_MS`, 10s) plus the async request-log flush, so it can overshoot by that much traffic and never undershoots; the TTL is the documented accuracy ceiling and is stated in the UI. Month means **calendar** month. Rate limits are per key **and** per user. A policy edit resets the window, or a lowered limit inherits an old count.
- Admission (`gateway-limits.ts`, `withAdmission` around `app.fetch`): `GATEWAY_MAX_INFLIGHT` caps **concurrent generations** (a stream holds a socket, an upstream connection and an account for as long as the model thinks) → 429 + `Retry-After: 1`; `GATEWAY_MAX_BODY_MB` → 413.
  - **The slot is held until the response STREAM ends**, not until the handler returns; a streaming route returns as soon as it created its `ReadableStream`. The body is re-emitted through a stream that releases on completion, cancellation and error (idempotently).
  - **It cannot be Hono middleware.** Returning a new `Response` when `c.res` is set makes Hono re-wrap it, and in Bun the second wrapper lands on a locked stream: every request fails with `Body already used`. Wrapping at the outermost `fetch` is the only place it works.
  - **A `Content-Length` check alone is not a size cap**: Bun's own `Request` sets none, and chunked/HTTP2 bodies have none either. When the header is absent the body is read **bounded** to the cap and rebound onto the request.
  - Per-key concurrency (`maxSessions`, relabelled "Max Concurrent Requests") is registered on the Request by `requireCaller` and drained by `withAdmission`, the only code that sees the real end of a response. Counted only on `isGenerationPath`, the same predicate the global cap uses.

**Prompt cache, aliases, replay, attachments.**
- **Cache**: exact match only (sha256 of a canonical projection), only an explicit `temperature: 0`, never the agent loop or web search. An empty answer is never stored (a cached `""` is indistinguishable from a failure and outlives the cause). Re-storing must not reset `hits`; `savedUsd` is per entry so the overview multiplies by `hits`. The write is not awaited, so a repeat issued immediately can still miss.
- **Aliases**: a stable name a client sends instead of a real id, optionally pinned to a provider. No alias→alias chain (a cycle deadlocks routing silently) and no alias shadowing a real model id (which one wins would depend on an invisible order); an unknown **target** is only a warning because the price snapshot lags. A provider pin is a **filter with no fallback**. Aliases appear in `/v1/models` as `owned_by: "waypoint"` and stay **out of `buildModelCatalog`** (or they become routable models with no price). `allowedModels` accepts either the alias or its target.
- **Replay**: the normalized body is stored in `request_bodies` (bounded 64KB; `noLog` keys store nothing; **failed requests must store a body too**, or exactly the rows someone wants to retry are the ones that cannot be). Transport state (`signal`, `mcp`, `webSearch`, caller id) is never stored; non-text parts become a named placeholder counted in `strippedParts`. A replay runs with the **replayer's** authority, destination re-resolved through current routing; a truncated body answers 409 `NOT_REPLAYABLE`.
- **Attachments**: type comes from **magic bytes**, never the filename or `File.type` (a `.pdf` that is really a ZIP would reach the wrong parser). PDF via `unpdf`, DOCX via `mammoth`; `.doc` (OLE2) is unsupported because mammoth is OOXML-only, and a PDF with no text layer is usually a scan, reported as a **note** rather than an empty attachment. Vision plan per attachment: `native` / `text` / `describe` (a vision model describes it, the description travels as text) / `skipped` (named in the prompt so the model says so rather than guessing). An ingest error **fails the whole request** — a request the user thinks carried a file, but did not, is the worst outcome. Everything is in memory; nothing is written to disk.

**Legal documents.** `legal.documents` holds `{id,title,body,link,logo}[]`; `legal.footer` holds the login sentence. Legacy `legal.terms`/`legal.privacy` are read for compatibility and deleted on the first array write.
- **A stored empty array is authoritative** — falling back to the template on empty resurrects documents the moment the last one is deleted, i.e. a deletion that undoes itself.
- Body is plain text with `##` headings; a blank line ends a paragraph and consecutive lines are **joined** (hard-wrapped pasted policy must not break mid-sentence). The raw body is stored and sections parsed on read, so a later parser fix reaches text written before it.
- Footer markers are document keys (`{terms}`, `{privacy}`, `{cookies}`); validation compares markers against the document list in **both** directions, and deleting a document strips its marker **with the joining punctuation**. `link`/`logo` are allow-listed to `https?://…` or site-relative `/path` by a validator, not by render-time escaping. Reset exists only for templated documents.
- **`GET /legal` is a separate public mount**, not a path under `/settings`: inside an auth router it 401s for exactly its audience. It is `no-store` — a `max-age=60` made a saved edit invisible to the operator who just saved it. The links are `<button type="button">`, not `href="#"` anchors (an anchor navigates and puts a `#` in the URL for a document that opens in place).

**Audit.** `auditMutations()` is registered **once on the app**, in front of every route: a handler that describes its own change sets `audited` and is passed by, anything else mutating gets a coarse entry. Registering per router is how one forgets. It runs after the handler and records only `status < 400`.
- Coarse entries had no actor because `app.route()` gives a mounted router its own Hono `Context`; fixed with a `WeakMap<Request, actor>` (the same mechanism the concurrency slot uses).
- `diff()` must walk `before`'s keys absent from `after` (it once recorded removals only for whole-record deletes, so a field cleared alongside another change was silently omitted — a trail that reports some of a change reads as complete). A no-op update stores `changes: null`.
- Never a credential value; a key **prefix** is recorded. Secret-shaped fields are matched by **specific substrings** inside `diff()`, not a loose list: the first version redacted `maxSessions` (a real setting whose change then looked like a credential rotation) and would have redacted `maxOutputTokens`.
- Writes are queued and flushed on shutdown **after** the request log, and the shutdown path waits for them. There is **no write or delete route** by design: a log an operator can edit is not evidence. Generation, `/mcp/*` and `/auth/*` are excluded from the coarse fallback.

**Key rotation.** New secret issued, outgoing digest valid for `graceHours` (default 24h). **Exactly one previous generation** is accepted, matched in the same query (`OR`) with an absolute expiry; two overlapping windows make "which key is still valid" a question with several answers. `revoke` and closing a grace window must clear the digest **as well as** the expiry (an accepted credential with no expiry never stops being accepted). A grace-window request records the **old** prefix and carries `X-Waypoint-Key-Rotated` + `X-Waypoint-Key-Expires`, because a grace window with no signal is how a key silently rots. Before grace existed, rotation invalidated the old digest instantly and broke every agent holding it.


## 10. Web app

Two sibling shells, **two documents, two containers**, each with its own sidebar:

| Shell | Document | Entry | Sidebar | Page wrapper | Container |
|---|---|---|---|---|---|
| Console | `index.html` | `src/console.tsx` → `console-app.tsx` | app nav (`app-sidebar.tsx`) | **`min-h-full` floor** | `console` (`nginx/console.conf`, publishes 3000) |
| Chat | `chat.html` | `src/chat.tsx` → `chat-app.tsx` | conversation list (`chat-sidebar.tsx`) | **`h-full` definite** | `chat` (`nginx/chat.conf`, publishes 3100) |

**One image, two origins.** Both compose services build the same `waypoint-web` image and differ only in `command`, which selects an nginx **main** config (`-c`, because nginx takes a whole main config rather than an appended server block), and in the port it publishes. `apps/web/nginx/` holds `console.conf` (root `index.html`; `include common.conf` + `proxies.conf` + the `location = /mcp` page), `chat.conf` (root `chat.html`; `location = /` answers 301 `/chat`; the same `proxies.conf`), `common.conf` (http-level), `proxies.conf` (every proxied surface, included by **both** origins) and `docker-entrypoint.d/40-document-origins.sh` (writes `origins.js` from `CONSOLE_ORIGIN` / `CHAT_ORIGIN` at container start). The Dockerfile copies that directory to `/etc/nginx/waypoint/`, runs **`nginx -t` on both configs at build time**, and deletes `conf.d/default.conf` so a container started without a command answers nothing instead of a blank page.

Console pages: Dashboard (`/console`), Providers, ProviderDetail, Models, Quota, MCP, Personalization, Skills, Tasks, Users, Webhooks, Audit, Settings, Settings/keys, Account. Public: `/login`, `/setup`, `/health`. Bare legacy paths `<Navigate replace>` into `/console/...`; `/` and `*` → `/console`.

- **The split is a build input, not a route.** `vite.config.ts` lists both `index.html` and `chat.html` in `rollupOptions.input`; with one input the build emits one entry and both "pages" would load the same code. `boot.tsx` holds what both entries share (providers, `PersistGate`). The Vite dev server rewrites `/chat` to `/chat.html`, because the SPA fallback would answer `index.html`, boot the console bundle, and hand `/chat` to that bundle's catch-all — a reload loop.
- **The two shells are two origins, and that is the isolation.** `console` publishes `3000`, `chat` publishes `3100`; each answers its own document, its own `/login` and its own copy of the proxied surfaces (`proxies.conf`), so a session in one is **invisible** to the other - `localStorage` is per origin, and the dashboard token that the chat bundle used to be able to read on `:3000` is now unreachable from it. `console.conf` carries no `/chat` proxy at all and `chat.conf` never answers `index.html`, so `/console` cannot be loaded from the chat origin by any path, script or redirect. The cost is deliberate: **one sign-in per shell, for the same account**. Two consequences to keep in mind: SSO needs a registered callback URL per origin (`OIDC_REDIRECT_URI` is comma-separated, `redirectUriFor` picks the one the flow started on, an unlisted origin falls back to the first), and the cross-shell links are absolute URLs.
- **Where the other shell lives is a deployment fact, not a build input.** `origins.js` is generated at container start from `CONSOLE_ORIGIN` / `CHAT_ORIGIN` and read synchronously by `apps/web/src/lib/origins.ts` before the bundle runs. `documentUrl(target, path)` hands back an absolute URL cross-origin and a path otherwise, `homePath()` is the landing route of the shell that is running, and `CrossDocument` does the `location.replace` (JavaScript cannot navigate to another origin with a router push). Both env values default to empty, so a `bun run dev:web` session keeps behaving same-origin.
- **The containers are separately visible on purpose**: stopping `chat` leaves `:3000` at 200 and takes `:3100` down (verified), and `/health` reports `console` separately from `chat` because they are two probes of two processes on two origins (`WEB_ORIGIN` / `CHAT_WEB_ORIGIN`), each matched by its own `<title>`. `console` `depends_on` `chat` as `service_started` so the first request after `up` is not a cold 502.
- **`apps/web/tests/page-documents.test.ts` guards the split** (each document loads only its own bundle, both vite inputs, `origins.js` before the bundle, console serving no `/chat` and chat never serving `/index.html`, both including `proxies.conf` with the `/mcp` page kept in `console.conf`, the two published ports and the two origin envs, the Dockerfile's two `nginx -t` lines and its entrypoint hook, `homePath()` instead of `navigate("/")`, and the health probe's two origins). The cross-shell store keeps the shells talking about *which conversation is selected*; it cannot carry a session.
- **The two documents carry different `<title>`s on purpose**: `<title>Waypoint</title>` and `<title>Waypoint Chat</title>` are what `/health` probes for, each on its own origin (`WEB_ORIGIN`, `CHAT_WEB_ORIGIN`). A marker is still the only thing that distinguishes the two pages over HTTP, and now it is also the only thing that proves *which* container answered: both confs ship in the same image, so a swapped port would otherwise read as healthy.

- **The floor is not a definite height.** `min-h-full` lets a long table grow and scroll and keeps `pb-4` trailing the content; `h-full` there broke exactly that (padding stayed at 736px while the page ran to 1151px). But a floor gives descendants no definite height, so a page that scrolls internally cannot bound itself — `BOUNDED_ROUTES` (now **empty**, since chat left this shell) selects `h-full` for pages that own their scrolling. Do **not** use viewport arithmetic (`calc(100dvh - Npx)`); every version was off by the shell's exact chrome.
- Chat owns the only scroller: `SidebarInset` is `h-[calc(100dvh-1rem)] overflow-hidden`, the page fills it, and there is **no page-level `ScrollArea`** (it painted a track even when it never overflowed and could move the composer instead of the transcript). `100dvh` not `100svh`, or the composer sits under the on-screen keyboard.
- **Every flex child between the bounded root and a scroller carries `min-h-0`/`min-w-0`**; a flex item defaults to `min-height: auto` and refuses to shrink below its content, which reintroduces a page scrollbar.
- Cross-shell selection lives in `lib/conversation-selection.ts`, a module-level external store read via `useSyncExternalStore`. Snapshots must be **replaced** on write (identity compare) and carry a `revision` counter, because "new conversation" and "nothing selected" are both `id: null`.

**Chat / transcript.** Streams SSE into the bubble as deltas arrive; built from ai-elements (`trace`, `message`, `code-block`): `ThoughtRow` (Thinking while live, then Thought with duration), `ToolRow` (arguments in a CodeBlock, result truncated at 4000 chars), `SourcesRow`. Every non-text segment of a turn renders inside one `Trace`, then text, then sources.
- Citations: prose carries `[1][2]` with no link definitions; URLs live in the same message's `segments` JSON on its `web_search` results, and `lib/citations.ts` builds `index -> candidates` once per turn (one number can name several URLs). Chips are `bg-foreground/10`, never `bg-muted` (in dark mode those tokens are the same value).
- History: user folders above calendar buckets (Today/Yesterday/Previous 7/30/Older), with `Pinned` lifted above both and removed from every section. One folder per chat (`onDelete: SetNull`); collapsed folders are per browser. **Filing, renaming and pinning are metadata and must not move `updatedAt`** — `PATCH /conversations/:id` pins it to the value it read, or unfiling a chat drops it into "Today". Only `POST /:id/messages` moves it, and the title is derived only on the first turn so a rename is never overwritten. Search is server-side (`?search=`, title or message content) because the list is capped at 200 chats.
- Composer is an `@container/composer` query container; on phones it hides Tools/Search/model picker once the input has text, so dismissing the keyboard mid-message does not restore the row. The jump rail (one tick per user message, scroll-spy via `useMessageScrollerVisibility()`) is hidden below two messages.

**Data layer.** `lib/api.ts` attaches the JWT and on 401 **renews once** (single-flight) then retries; it clears auth only when renewal genuinely fails. `baseURL` lives on the `api` **instance**, not `axios.defaults` — using the global made renewal POST to `/auth/refresh`, which nginx does not proxy, so the SPA fallback answered `index.html` and every renewal failed silently.
- **A bare `fetch("/api/...")` sends no credentials and gets 401 → `clearAuth()`.** `apps/web/tests/api-credentials.test.ts` fails the suite for any such call outside a public allowlist. Verifying an endpoint directly with a token cannot catch this; only a real browser session can.
- `isCredentialCheck()` excludes `/auth/login` and `/auth/register` from renewal: a rejected login was being retried with the same already-spent captcha token.
- `PersistGate` wraps the app, so rendering and every query wait for redux-persist rehydration. A hand-injected localStorage session **will** be wiped by the interceptor's first 401 and looks like a second bug.

**Shared components.** `components/data-table.tsx` is the only table implementation (TanStack Table **v9** `createTableHook`, not v8 — the shadcn docs assume v8). Use `SortableHeader` in every column header; widths are `w-full` + `table-fixed` with a `meta.className` width on every column except the one absorbing the remainder, and right-aligned cells need `align="right"` **and** `text-right tabular-nums`. `pagination` is opt-in but the feature is registered on every table at page size ten, so omitting it still slices rows with no pager. Tables scroll through `ScrollArea`, never a nested one (it captures the sticky header); `use-fill-height.ts` caps by a share of the enclosing scroller, so no fixed `h-[400px]`. `page-header-actions.tsx` portals page-owned controls into the header slot; `lib/notify.ts` is the only toast module (`grep 'from "sonner"'` should match just it and `ui/sonner.tsx`). Base UI: components take a **`render` prop** and do **not** support `asChild` (a `tsc` error); `onValueChange` is `(value: string | null, details) => void`; `Select` needs an `items` map on the root or the closed trigger prints the raw value (`role_sys_admin` instead of "Admin"), and a `value=""` option must become a `placeholder`.

**Styling.** Tailwind + shadcn, registry style **`base-nova`** (with `rtl: true`), neutral base, CSS variables, dark mode default. Utility `cn()` from `@/lib/utils`; the CLI may emit `from "cn"` and add a `cn` package — normalize and drop it.
- **No em dashes in user-visible copy** (labels, tooltips, toasts, dialogs, titles). Use a period, comma, semicolon or hyphen; a missing value renders as `-`. Grep the **built** bundle to check, because comments are stripped there.

## 11. Cross-cutting traps

1. **`tsc` does not catch a field removed from a Prisma model inside `create`/`update` `data`.** Prisma's input types are mapped unions (`XOR<…>`) that defeat the excess-property check, so `prisma.account.create({ data: { userId } })` typechecks and fails only at runtime with `Unknown argument 'userId'`. After any schema rename, **grep the routes for the old name**.
2. **Errors use each protocol's own envelope.** Waypoint's `{success:false}` breaks those clients. `protocolErrorEnvelope` is the single definition: 401 → `invalid_api_key`/`UNAUTHENTICATED`, 403 → `permission_denied`/`PERMISSION_DENIED`, 429 → rate-limit spellings, 5xx → `api_error`, 413 → `request_too_large`, model refusal → `model_not_allowed`. A 429 labelled `authentication_error` tells a client to discard a working key and stop retrying, exactly backwards.
3. **`/v1/models` is unauthenticated by design** and exposes the provider lineup, ids, pricing and full capability metadata. Re-add auth if the gateway is ever exposed beyond a trusted network.
4. **A model id is not unique across providers.** Verify disable/enable against the `(provider, id)` **pair**; `data.some(m => m.id === id)` reports a false failure.
5. **`buildModelCatalog()` must never filter a provider sync.** The catalog is assembled **from** `Account.models`, so filtering a fresh provider list against it is circular: an empty stored list made every fetched id look unnamed, the sync wrote an empty list, and the next run read the emptiness it had just written (the account could never recover: "listed 35 models, but the catalog knows none of them" → `Synced 0 models` forever). The sync filter reads `ModelPrice` directly, and a sync that matches nothing must never overwrite a working list.
6. **"No catalog entry" usually means a stale snapshot.** Run `POST /prices/sync` before investigating an id mismatch as a code bug. The skipped panel shows `priceSnapshot.syncedAt` with a Refresh prices button, because a model sync alone can never fix a stale snapshot.
7. **A disabled model must stay in `/providers/:provider/models`** (added back from `Account.models`), or it vanishes the moment it is switched off and its switch becomes unreachable.
8. **Four columns are camelCase with no `@map`**: `model_prices."syncedAt"`, `model_prices."cacheRead"`, `model_prices."cacheWrite"` and `requests."timestamp"`. Raw SQL must quote them or Postgres lowercases the name and errors `column synced_at does not exist`. The two cache columns also need a sqlx `#[sqlx(rename)]` on the row struct, a different mechanism with the same cause: without it a `SELECT *` fails at runtime with `no column found for name: cache_read`, which is how it surfaced the first time anything selected the whole row.
9. **A free model still needs a catalog row.** `syncPrices` skips only `undefined` input/output; `0` passes. Skipping zero-cost entries makes free models unnameable, and unnameable = not routable. If `syncPrices` is ever changed to prune absent rows it must skip `source: "provider"` and `"models.dev:alias"`.
10. **`PROVIDER_MAP` is many-to-one** (`openai` and `codex` both bill as `openai`); an inverted object keeps only the last entry.
11. **Clearing a nullable `Json` column needs raw SQL.** Prisma distinguishes `DbNull` from `JsonNull` and neither is a plain `null`, so the obvious call silently leaves a budget cap in force. The same trap forces the JS filter in `GET /budgets`.
12. **`hono-env.d.ts` must contain an `import`/`export`** so `declare module "hono"` augments rather than replaces the package types; omitting it breaks every `from "hono"` import. `Account` in `packages/types` must declare every credential field the adapters read.
13. **Route order beats specificity**: `/v1/gateway-keys/usage` before `/:id`, `/conversations/folders` and `/prompts/*` before `/:id`, `/mcp/check-all` before `/:slug`. Hono dispatches to the first matching pattern, so the literal is read as an id and answers a 404 that looks like a missing row.
14. **Local imports use `.js` extensions even in TS** (Bun resolves to `.ts`).
15. **`bun test` writes its summary to stderr.** Piping it through PowerShell reports exit code 1 even with `0 fail` — a pipeline artifact. Check the unpiped exit code and never "fix" a green suite. Every test encodes something that was wrong at some point; add one when you fix a bug.
16. **Bun's server needs `idleTimeout: 255`.** The 10s default reaps a silent stream mid-request (observed TTFT 11-21s).
17. **Startup order is load-bearing**: `ensureSystemRoles()` → per-replica loops (`startModelCatalogSync`, `startQuarantineSync`, `startCacheSweep`) → `loadInstanceSettings()` **before** the workers (or a sweep reads a default where an operator set something else) → `startBackgroundWork()` after it.
18. **A dashboard route must not collide with a proxied prefix.** `location /mcp/` vs the page `/mcp` bit: nginx answered `/mcp` with a 301 to `/mcp/`, which the prefix block proxied, so a hard load of the MCP page never reached the SPA (the client-side link worked, which is why it went unnoticed). Fixed with `location = /mcp { try_files $uri /index.html; }`; any new top-level route sharing a name with a proxy prefix needs the same.
19. **Every API proxy block sets `proxy_buffering off`**, or SSE arrives as one lump. **nginx must resolve the upstream at runtime or scaling is a no-op**: a literal `proxy_pass http://api:3001` is pinned at start, so `--scale api=3` sent everything to one replica. `resolver 127.0.0.11 valid=10s` plus a **variable** upstream; with a variable nginx does not append the URI, so prefix-strip locations use `rewrite ^/api/(.*)$ /$1 break`.
20. **Do not read `${DATABASE_URL}` in `docker-compose.yml`.** The host `.env` holds the dev URL (`localhost:5432`), and interpolating it pointed the container at itself (`P1001`). Container URLs use compose-scoped names (`WAYPOINT_DATABASE_URL`).
21. **Account health benches on deterministic failures only** (401/402/403/404, or a funds message), never 429/5xx, and never the last usable account, so a fully benched pool degrades to the previous behaviour instead of failing instantly.
22. **`Account.tokenExpiresAt` is Unix seconds; `sessionExpiresAt` is an ISO string.** Rendering them the same way puts one 50 years out.
23. **A provider id rename touches four spellings** (`github_codex`, `github-codex`, `GitHubCodex`, `githubCodex`): snake_case ids, kebab-case URL slugs, PascalCase classes. Missing one produces a silently unregistered adapter, not a type error.
24. **A provider's `/models` is a catalogue, not an entitlement list.** Copilot exposes no entitlement signal: of 56 listed models only the `gpt-4o` family actually served, and both `policy.state: "enabled"` and no-`policy` rows returned 400. Some over-advertising is unavoidable and is not a bug to chase; the Test button is the only truthful check. Rows with `policy.state === "disabled"` are dropped (the owner has not opted in yet).
25. **Codex `client_version` is a required QUERY PARAMETER**, not just a header. Omitting it answers `400 … loc: ('query','client_version')`, which reads like an auth failure. The backend validates auth **before** query parameters, so a probe with a bogus token returns 401 either way — a clean 401 proves nothing about parameters.
26. **Codex tool definitions use the FLAT Responses shape** `{type:"function", name, parameters}`. The nested Chat-Completions shape is accepted as a tool with **no name**, so the model is offered a tool it cannot call and it looks like the model declining (a silent wrong answer, not a 400). A `tool` message becomes `{type:"function_call_output", call_id, output}`; the assistant's own calls must be replayed as `{type:"function_call", …}` items **before** its text. `finishReason` must be `tool_calls` when a call was made, or the loop becomes a no-op that answers with an empty reply.
27. **Codex reasoning must be requested**: `include: ["reasoning.encrypted_content"]` alone yields no summary frames; the backend streams `response.reasoning_summary_text.delta` only when the body carries `reasoning: {summary: "auto"}`. Send it **only** on the ChatGPT session path (the platform API rejects `reasoning` on a non-reasoning model). Its `/models` envelope is `{models:[{slug, …}]}` — rows under `models`, routable id is `slug`; reading `data[].id` yields an empty array with HTTP 200, which surfaced as "Synced 0 models".
28. **`auth.openai.com` sits behind Cloudflare and answers 403 + a challenge page to non-browser clients**, and returns 302 for almost any `redirect_uri`. The Codex redirect URI cannot be substituted: the login only completes at the **registered** address (`http://localhost:1455/auth/callback`), which is why the gateway serves that port itself. Probing what an endpoint accepts is not the same as knowing what the flow requires.
29. **GitHub answers the device-flow poll with HTTP 200 and an `error` field**; `authorization_pending`/`slow_down` are healthy in-progress states, and `slow_down` honours the longer interval GitHub sends back. **The GitHub token is not the inference credential**: `api.githubcopilot.com` needs a short-lived Copilot token minted per request, and `validateConfig` exchanges too, so an account without a Copilot subscription fails validation instead of looking healthy and 401ing at inference.
30. **`@deepseek-ai/dsh-llm-pi-ai` resolves capacity with `Number.isInteger`** — a string silently fails and the model ends up with no limit and is marked invalid. Emit real JSON numbers in every spelling (`limit.{context,output}`, `context_length`, `max_output_tokens`, `contextWindow`, `maxOutputTokens`).
31. **The Cap site key is part of the widget's ENDPOINT PATH** (`/<siteKey>/challenge`), so build the endpoint from the key (`/cap/<siteKey>/`), never restate it. `location ^~ /cap/` needs the `^~` (a regex location outranks a plain prefix, so `/cap/assets/widget.js` matched the static block and 404'd without reaching Cap). The Redis Cap stores its **site keys** in must persist (`--appendonly yes` + a volume): with no persistence a container recreate wiped the key and every sign-in failed with "Invalid site key or secret". That is why `redis` itself is persisted and why Cap lives in **db 1** of it rather than in a second container: one instance, two logical databases, and the persistence trade is paid once (the gateway's only durable key is a `PX`-bounded lease, which expires anyway). A db is **not** a security boundary - a `FLUSHALL` by either process takes the other down.
32. **A 200 this client cannot read is an outage, not a refusal.** `interpretSiteverify` maps every 4xx to `invalid` and everything else (including a 200 without `success: true`) to `unavailable`; calling that `invalid` tells the user to solve the widget again, the one action guaranteed to keep failing, and hides an infrastructure fault behind a message about their browser. A Cap token is deleted on first verification, so the form must clear the widget in `onSettled` after every attempt that reached the API.
33. **Do not set `Connection` on the origin SSE response.** It is hop-by-hop: nginx reported "upstream prematurely closed connection" and the client saw ECONNRESET while the API logged 200. Use `X-Accel-Buffering: no` plus `Cache-Control: no-cache`.
34. **Do not re-emit `tool_call` for a gateway-executed tool.** The adapter already streamed it, so the duplicate row spins forever (measured: 6 rows, 4 stuck). Emit `tool_result` only.
35. **Quarantine is applied AFTER `capableAccounts`, not before** — `capableAccounts` can return the full pool, which would let a benched account back in.
36. **The `api` service must not publish a port** (it breaks `--scale api=N` with "port is already allocated"). Host access is the `oauth` service, which also owns 1455 because the Codex sign-in state is a module-level Map in that process.
37. **A `DropdownMenuLabel` outside a `DropdownMenuGroup` throws** ("MenuGroupContext is missing", surfaced as "Base UI error #31") **and the whole React root unmounts**. It bit inside `InputGroupAddon`; the Commands menu moved outside the `<form>`.
38. **A correct rebuild is invisible until the browser is told the document changed.** Hashed bundles are `immutable` for a year; with no `Cache-Control` on the documents a browser caches `index.html` / `chat.html` **heuristically** (10% of their age by `Last-Modified`) and re-serves the previous one, which imports the previous bundle out of its own cache. A page deleted from source therefore keeps working, and navigating chat → console (a full document load) brings it back every single time. Both documents now answer `Cache-Control: no-store` (`location /` in `console.conf` and `chat.conf`, `location = /mcp` in `console.conf`); assets stay immutable. Diagnose "my change is not live" by comparing the asset hash in the **served** document with `ls /usr/share/nginx/html/assets` in the container, not by rebuilding again.

## 12. Verification

- `bun run lint` → 0 errors in all six workspaces; `bun run test` → 188 pass / 0 fail / 17 files; `bun run verify` = both. CI runs install, `bunx prisma generate`, lint, test — nothing needs a DB, credential or Docker.
- `apps/api/tests/` covers pure logic only: protocol envelopes, admission, budgets, alias validation, rate-limit windows, tenant scoping, CSV escaping, statement windows, audit redaction, replay stashing, provider shape mapping, captcha interpretation, instance-settings bounds, keyword matching, legal parsing, auth refresh. `apps/web/tests/` guards dashboard calls that bypass the shared axios instance, plus login-retry classification, citations, QR, about manifest and legal footer.
- **Live evidence for every feature is in `FEATURES.md`**, not in CI, because it needs the real stack and real providers. When you change a feature, add its evidence there.
- Assertions that actually prove things: `requests.ttft_ms IS NOT NULL` for a streamed call (never assert on the response body), the `requests` row **count** before/after a streamed call (must be 1), `upstream_attempts` for routing order, `lastStatus: null` for a webhook that never got an answer.

## 13. Deliberately deferred / cut

Deferred: CPU-heavy work in a Bun Worker; per-chunk SSE framing without re-stringifying the envelope; Redis-shared rate limits; an admin UI for `outcome`/`upstream_attempts`; `stream()` for gemini/xiaomi_mimo/deepseek_web; Codex tool-call support in the client loop.

**Cut, with tables dropped from the schema** (`prisma db push` drops them on container start, so in-flight work is discarded by design): embeddings (`/v1/embeddings`, `Adapter.embed`), the Batch API (`/v1/files`, `/v1/batches*`, `BatchFile`/`BatchJob`/`BatchItem`), the invoice view (`GET /tokens/invoice`), and the semantic prompt cache (`cosineSimilarity`, `PromptCacheEntry.embedding`). `GET /tokens/export` survived for `services/billing.ts`.

