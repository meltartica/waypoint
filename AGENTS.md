# Waypoint — LLM Gateway

Monorepo (Bun workspaces). Runs on **Bun** throughout — package manager, dev server, runtime.

## Workspaces

| Package | Dir | Role |
|---|---|---|
| `@waypoint/api` | `apps/api/` | Hono HTTP API (port 3002, default: 3002) |
| `@waypoint/web` | `apps/web/` | React 19 + Vite frontend (port 5173) |
| `@waypoint/cli` | `apps/cli/` | Commander.js CLI (`waypoint` bin) |
| `@waypoint/types` | `packages/types/` | Shared TS interfaces (provider names, messages, error types, adapter interface) |
| `@waypoint/adapters` | `packages/adapters/` | 12 provider adapters (OpenAI, Anthropic, Gemini, Groq, DeepSeek, Mistral, Ollama, etc.) + router, token counter, OAuth |
| `@waypoint/utils` | `packages/utils/` | Encryption, logger (winston), rate limiter, error handler, validators, exponential backoff |

## Commands

```sh
bun run dev          # concurrently runs dev:api + dev:web
bun run dev:api      # bun --filter @waypoint/api dev
bun run dev:web      # bun --filter @waypoint/web dev
bun run build        # build all workspaces
bun run lint         # tsc --noEmit in every workspace
```

**Per-package scripts:**
- API: `dev` = `bun --watch src/index.ts`, `build` = `tsc`, `lint` = `tsc --noEmit`
- Web: `dev` = `vite`, `build` = `tsc && vite build`, `lint` = `tsc --noEmit`
- CLI: `dev` = `tsx src/index.ts`, `build` = `tsc`, `lint` = `tsc --noEmit`
- Other packages: `lint` = `tsc --noEmit` only

## Database

```sh
docker-compose up -d postgres redis   # start infra
cp .env.example .env                  # configure DB URL etc.
bunx prisma generate                  # generate Prisma client (required before dev)
bun run db:push                       # push schema (prototyping)
bun run db:migrate                    # create migration
bun run db:seed                       # run prisma/seed.ts
```

- Prisma 7.x with `prisma.config.ts` (new config format), `@prisma/adapter-pg`, driver `pg`.
- Schema at `prisma/schema.prisma`. Generated client ends up in `generated/prisma/` and `src/generated/prisma/` (both gitignored).
- Migrations in `prisma/migrations/` (gitignored per `.gitignore`).

## Dev Server Details

- **API** starts on port 3002 (`bun --watch apps/api/src/index.ts`).
- **Web** starts on port 5173. Vite proxies `/api/*` → `http://localhost:3002` (strips `/api` prefix).
- Web uses `@/` path alias → `./src/*`.
- Dark mode default (`<html class="dark">` in `index.html`).

## Style & Code Conventions

- **Import extensions**: All local imports use `.js` extensions (`from "./routes/auth.js"`) even in TS. Bun resolves these to `.ts` at runtime.
- **Lint = typecheck**: No ESLint, Prettier, or Biome. Only typechecking via `tsc --noEmit`.
- **No test framework**: No Jest/Vitest config exists. Skip test-related expectations.
- **Tailwind + shadcn/ui**: New York style, Zinc base color, CSS variables. Components in `apps/web/src/components/ui/`. Utility `cn()` from `clsx` + `tailwind-merge`.
- **State**: auth only via Redux Toolkit + Redux Persist (localStorage). RTK Query not used yet.
- **HTTP client**: Axios instance (`apps/web/src/lib/api.ts`) auto-attaches JWT and handles 401 → logout.
- **No CI**: No `.github/workflows/` directory.

## Architecture Notes

- API entry: `apps/api/src/index.ts` — mounts `/auth`, `/providers`, `/accounts`, `/v1`, `/v1beta`, `/api`, `/tokens`, `/settings`, `/prices`.
- **Multi-protocol surface.** Four protocol families sit on one normalized core (`ChatRequest`/`ChatResponse` via `providerService.chat`), so no routing, fallback or pricing logic is duplicated. A client picks whichever its tool speaks:

  | Protocol | Endpoints | Typical client |
  |---|---|---|
  | OpenAI Chat Completions | `POST /v1/chat/completions` (JWT) | OpenCode, DSH, ZCode |
  | OpenAI Responses | `POST /v1/responses` | Codex |
  | Anthropic Messages | `POST /v1/messages`, `/v1/messages/count_tokens` | Claude Code |
  | Gemini native | `POST /v1beta/models/{model}:generateContent`, `:streamGenerateContent`, `GET /v1beta/models` | Gemini CLI |
  | Ollama | `GET /api/version|tags|ps`, `POST /api/show|chat|generate` | Ollama-based tools |

  - **Auth is protocol-native** (`middleware/protocol-auth.ts`): `x-api-key` (Anthropic), `Authorization: Bearer` (OpenAI/Ollama), `x-goog-api-key` or `?key=` (Gemini). A `GatewayKey` or a dashboard JWT both work, so the UI can smoke-test any surface. Every route maps onto the same `userId` that `authMiddleware` sets.
  - **Errors use each protocol's own envelope** (Anthropic `{type:"error"}`, Gemini `{error:{code,message,status}}`, Ollama `{error:"…"}`, OpenAI `{error:{…}}`) — Waypoint's `{success:false}` would break these clients.
  - **Streaming is incremental and logged.** `ProviderService.chatStream` yields structured `StreamEvent`s (`text`, `tool_call`, `usage`, `done`) and writes the **same `requests` row** as `chat()`, so streamed agent traffic still appears in Cost/Usage/analytics. Wire formats stay distinct: OpenAI/Antthropic/Gemini use SSE (each with its own event names — Anthropic `message_start`→`content_block_*`→`message_delta`→`message_stop`, Responses `response.created`→`response.output_text.delta`→`response.completed`), OpenAI terminates with `data: [DONE]`, and Ollama uses **NDJSON**, never SSE.
  - **Tool-call arguments stream as partial JSON fragments** (`argumentsDelta`, keyed by `index`); consumers must concatenate before parsing. Tool definitions and calls are normalized once (`ToolDefinition`/`ToolChoice`/`ToolCall`) and mapped per wire format in `openai-compat.ts` / `anthropic-compat.ts`.
  - **A provider without `stream()` never fails a streamed request** — `chatStream` falls back to the buffered `chat()` path and emits the result as one `text` event plus `done`. Providers with `stream()` today: openai, deepseek, groq, anthropic, github_copilot, github_codex, opencode_go, opencode_zen.
  - **Exactly one terminal event per stream.** The adapter's own `done` is swallowed by `chatStream`, which emits a single authoritative `done` after the loop resolves tool fragments and usage. Forwarding both produced duplicate `message_stop` / `response.completed`, which clients handle unpredictably.
  - Model listing comes from **one shared builder** (`services/model-catalog.ts`), used by `/v1/models`, `/v1beta/models`, `/api/tags`, `/api/show` and `/providers/:provider/models`, so the surfaces cannot drift apart.
  - Gemini routing gotcha: Hono will not expose a param spanning an escaped `:method` suffix, and dispatches to the **first** route matching a pattern, so one wildcard handler captures the segment, splits on `:` and branches on the method.
- **MCP gateway.** `McpServer` holds each registration (stdio `command`/`args`/`env`, or an http `url`) with a user-editable **unique slug** that forms the public path. `apps/api/src/routes/mcp.ts` serves `POST|GET /mcp/<slug>`; `apps/api/src/services/mcp.ts` speaks JSON-RPC 2.0 to the upstream over stdio or streamable HTTP.
  - The endpoint follows the MCP **2025-11-25** transports spec: `Accept` must include **both** `application/json` and `text/event-stream` (else 406); a JSON-RPC *request* returns 200 with JSON; a *notification or response* (no `id`) returns **202** with no body; `GET` returns **405** because this gateway proxies per request and holds no server-initiated stream. Unknown/disabled slug → 404.
  - **stdio executes a local process with the API's privileges.** Only a command registered in the DB is ever run — never one taken from a request path — and every spawn is killed in a `finally` with a 30s ceiling, so requests cannot leak children. On Windows the spawn uses `shell: true` because `npx`/`npm` are `.cmd` shims.
  - Dashboard CRUD is JWT-gated at `/mcp` (list/create) and `/mcp/:id` (patch/delete), plus `POST /mcp/:id/probe` which runs `initialize` + `tools/list`. Hono prefers the static `/` and `/:id/probe` paths over the public `/:slug`, which was verified rather than assumed.
  - The `slug` is the single source of the URL; collisions are reported with 409 rather than silently suffixed.
- QuickChat now **streams** (`apps/web/src/pages/QuickChat.tsx`): it consumes the SSE endpoint, fills the assistant bubble as deltas arrive, and renders each event as a shadcn `Marker` (a `role="status"` marker with `Spinner` + `shimmer` while live, a row per tool call, and a `border` variant summary on completion). It previously buffered the response and showed a fake progress indicator driven by a `setInterval`; that timer is gone.
  - `Marker`/`Spinner` were added via the shadcn CLI. Note the registry now installs a `cn` package and imports from `"cn"` — both new components were normalized to `@/lib/utils` like the rest of the codebase, and that dependency was dropped.
  - `components.json` style is **`base-nova`** (with `rtl: true`), not "New York" as an earlier version of this file claimed. These components are base-ui based and do **not** support `asChild`; they use a `render` prop. Several existing files still pass `asChild` to base-ui triggers, which is a known `tsc` error in this repo.
- OpenAI-compatible surface: `GET /v1/models` (`apps/api/src/routes/models.ts`) is **unauthenticated by design** — it advertises the models the gateway can route, which is the same set for every caller. It is sourced from the model lists synced onto **all active accounts** (every user's), deduped per provider. Entries are the OpenAI model object (`id`/`object`/`created`/`owned_by`) where `id` is the exact string to send back to `/v1/chat/completions`, plus catalog extensions: `name`, `description`, `family`, `pricing`, `cost`, `limit`, and `config`.
  - **Capacity is exposed at the top level, in every spelling clients probe.** `limit.context`/`limit.output` are lifted out of the catalog config because clients read the *listing entry*, not nested config. Emitted as real JSON numbers: `limit.{context,output}` (models.dev), `context_length` (OpenRouter), `max_output_tokens` (OpenAI Responses), and `contextWindow`/`maxOutputTokens` (pi-ai/DSH and ZCode). `@deepseek-ai/dsh-llm-pi-ai` resolves them via a `capacity()` helper requiring `Number.isInteger` — a string silently fails and the model ends up with no limit (and is marked invalid).
  - Only models the catalog knows **for their own provider** are listed. An account model whose id has no models.dev entry for that provider (e.g. `opencode_go`'s `deepseek-flash`, whose id exists in models.dev only under the `deepseek` provider) is omitted, so every advertised model is priced and described. Filtering happens on the read path only — `Account.models` stays faithful to what the provider reported.
  - `config` comes from `ModelPrice.config`, a JSON column holding the whole catalog object. Sync persists every models.dev field instead of only the ones currently read, so new upstream fields need no schema change.
  - Because it is public, it exposes your provider lineup (`owned_by`), model ids, pricing, **and full model capability metadata** to anyone who can reach the port. That is deliberate; re-add auth if the gateway is ever exposed beyond a trusted network.
  - The gateway-key credential (`GatewayKey`/`keyHash`) still exists for key *management* at `POST /v1/gateway-keys` (JWT-gated) but nothing currently validates a key on a request path.
  - Vite proxies `/v1` verbatim to the API (in addition to `/api`), so `localhost:5173/v1/models` works in dev. That is dev-only: the `web` service in `docker-compose.yml` (nginx) would need the same rule to match in a container.
  - `GET /providers/:provider/models` (JWT) keeps `data` as a plain `string[]` for existing consumers and adds a parallel `details` array carrying the same `name`/`limit`/`context_length`/`max_output_tokens`/`pricing` per id. The dashboard's model cards read `details` to show `1M ctx · 384K out`.
- Adapter pattern: each provider implements `ProviderAdapter` interface from `@waypoint/types`. Adapters live in `packages/adapters/src/providers/`.
- Usage analytics: `apps/api/src/services/analytics.ts` aggregates over the `requests` table, which is the **single source of truth** for gateway usage — every routed call writes there. `TokenLog`/`token_logs` was retired; it was read by `/tokens/usage` but never written by anything.
  - `GET /tokens/analytics?range=hours|days|months|total` returns `{ totals, series, byModel, byUser? }`. Time series use SQL `date_trunc` because Prisma `groupBy` cannot bucket time. `range=total` collapses to one bucket.
  - `byModel` rows carry `model` (the routable id, as sent by the caller) and `name` (the models.dev display name, `null` when the catalog does not know it). Rows are grouped by model id alone so one model stays a single row across providers; the provider is not grouped on, only used to look the name up.
  - `totals.tokens` is `input + output` only. Provider cache tokens (`cacheReadTokens`/`cacheWriteTokens`, mapped in the anthropic/openai/deepseek adapters) are reported per model and user and are deliberately **not** added in, because OpenAI's `prompt_tokens` already includes cached tokens while Anthropic's `input_tokens` excludes cache reads.
  - `include=users` returns the cross-user breakdown and is **admin-only**: non-admins get 403 for an explicit request, and `byUser` is omitted entirely otherwise. `User.role` is looked up per request by `middleware/auth.ts` (not a JWT claim, so a demoted admin loses access immediately); the first registered account is created as `admin`.
- Model pricing: `apps/api/src/services/pricing.ts` owns token→USD. `ModelPrice` holds a models.dev snapshot keyed `(provider, model)`, all values **USD per 1,000,000 tokens**.
  - Sync with `bun run prices:sync`, or admin-only `POST /prices/sync`; `GET /prices` reports coverage. `PROVIDER_MAP` maps Waypoint providers to models.dev ids (`opencode_zen`→`opencode`, `opencode_go`→`opencode-go`, `xiaomi_mimo`→`xiaomi`, `github_copilot`→`github-copilot`; `deepseek_web`/`github_codex` are absent, so they are always unpriced). Model lookup tries the exact id, then the bare id after the last `/`.
  - **Cache tokens are never double-charged.** `CACHE_INSIDE_INPUT` lists providers whose reported input already contains cached tokens (OpenAI family), so their billed input is `input − cacheRead`; Anthropic-style providers report cache separately and bill the full input.
  - **No estimated prices.** A model absent from the catalog is stored at `cost = 0` with `requests.unpriced = true`, and the dashboard surfaces the count. The old hardcoded per-provider table and its `$1/$3` fallback are gone — they overcharged e.g. opencode_go requests by ~5×.
  - Only the base rate is stored: models.dev's context-dependent `tiers`/`context_over_200k` prices are not modelled, so long-context calls bill at the base rate. Historical rows are never repriced.
- Dashboard: `apps/web/src/pages/Dashboard.tsx` is the single usage surface (cards, range-scoped Cost/Token graphs, sortable per-model and per-user tables, request log). It replaced the former `pages/TokenUsage.tsx`. Breakdown tables hand-roll sorting rather than use `@tanstack/react-table` v9's header-sort surface.
- CLI entry: `apps/cli/src/index.ts` — 5 commands: login, providers, accounts, chat, status.
- Prisma client singleton: `apps/api/src/services/prisma.ts` — global cached, logs queries in dev, uses `@prisma/adapter-pg`.
- `generated/` and `src/generated/` are Prisma client output (in `.gitignore`).
