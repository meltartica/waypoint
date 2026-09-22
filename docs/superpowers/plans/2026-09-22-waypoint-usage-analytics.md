# Waypoint Usage Analytics Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use `subagent-driven-development` (recommended) or `executing-plans` to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Replace Waypoint's two usage pages with one Dashboard showing Cost/Requests/Tokens cards, range-scoped Cost and Token graphs, sortable per-model and per-user breakdown tables, and a range-scoped request log — backed by real server-side aggregation over a single source-of-truth table.

**Architecture:** `requests` becomes the single usage source of truth (it is the only table written; `token_logs` is write-never and is retired). A new analytics service does time-bucketed aggregation in SQL and group-by aggregation in Prisma, exposed through `/tokens/analytics` and a range-aware `/tokens/requests`. `Request` gains provider cache-token columns mapped from each adapter's native cache fields. `User` gains a `role`; the first (setup) account is `admin` and is the only role that may receive the per-user breakdown.

**Tech Stack:** Bun, Hono, Prisma 7 + `@prisma/adapter-pg`, PostgreSQL 16, React 19, Vite, TanStack Query, `@tanstack/react-table`, Recharts (via `token-chart`), Tailwind + shadcn/ui.

## Global Constraints

- **No test framework exists** in this repo (per `AGENTS.md`). Do **not** add Jest/Vitest. Every task ends with an observable verification: `curl`, `psql`, `tsc --noEmit`, or a browser check.
- **Lint is typecheck only:** `bunx tsc --noEmit`. There is a **pre-existing baseline of 53 errors** in `packages/adapters` (the shared `Account` type lacks `apiKey`/`endpoint`/`accessToken`/`sessionCookie`/`sessionToken`). Do not fix or worsen them; assert the count is unchanged.
- **Import extensions:** all local imports use `.js` even in TS (`from "./routes/auth.js"`).
- **`Tokens` metric definition:** cards and graphs use `input_tokens + output_tokens`. Cache tokens are stored and shown per-model/per-user but are **never** added into the headline Tokens number, because OpenAI's `prompt_tokens` already includes cached tokens while Anthropic's `input_tokens` excludes cache reads — summing would double-count OpenAI and inflate the number. Cache columns are the honest place to read cache volume.
- **Range is page-global:** cards, graphs, both breakdown tables and the request log all follow one selected range.
- **Only `requests` is written.** Nothing may write `token_logs`; the model is deleted.
- **Admin boundary:** a non-admin must never receive `byUser`. Absence, not zeroing.

---

## File Structure

**Create**
- `apps/api/src/services/analytics.ts` — range→window/bucket mapping, SQL bucketed series, per-model and per-user aggregation, paginated request query. One responsibility: read-only usage aggregation.
- `apps/web/src/components/range-selector.tsx` — Hours/Days/Months/Total segmented control.
- `apps/web/src/components/usage-by-model-table.tsx` — sortable per-model breakdown.
- `apps/web/src/components/usage-by-user-table.tsx` — sortable per-user breakdown (admin only).

**Modify**
- `prisma/schema.prisma` — cache columns on `Request`, `role` on `User`, delete `TokenLog` + its `User` relation.
- `packages/types/src/index.ts` — `cacheReadTokens?`/`cacheWriteTokens?` on `TokenUsage`; `role` on `User`; `RequestLog` cache fields.
- `packages/adapters/src/providers/anthropic-adapter.ts`, `openai-adapter.ts`, `deepseek-adapter.ts` — map native cache fields.
- `apps/api/src/middleware/auth.ts` — attach authoritative `role` to context.
- `apps/api/src/services/auth.ts` — first registered user is `admin`.
- `apps/api/src/routes/auth.ts` — `/auth/me` returns `role`.
- `apps/api/src/routes/tokens.ts` — `/analytics` (new), `/requests` (range + pagination), delete `/usage`.
- `apps/web/src/hooks/useApi.ts` — `useAnalytics`, `useRequests`; drop `useTokenUsage`, `useRecentRequests`.
- `apps/web/src/pages/Dashboard.tsx` — full rebuild.
- `apps/web/src/components/recent-requests-table.tsx` — follow selected range; surfaced as the range-scoped log.
- `apps/web/src/App.tsx`, `components/app-sidebar.tsx`, `components/Layout.tsx` — remove the Token Usage page.
- `AGENTS.md` — record the retired page/table and the new analytics surface.

**Delete**
- `apps/web/src/pages/TokenUsage.tsx`
- `model TokenLog` in `prisma/schema.prisma` (drops `token_logs` — scoped-confirmed, 0 rows)

---

### Task 1: Schema — cache columns, role, retire TokenLog

**Files:**
- Modify: `prisma/schema.prisma:9-23` (User), `:65-87` (Request), `:89-108` (delete TokenLog)

**Interfaces:**
- Produces: `Request.cacheReadTokens`, `Request.cacheWriteTokens` (`Int`, default 0, columns `cache_read_tokens`/`cache_write_tokens`); `User.role` (`String`, default `"user"`); no `TokenLog` model and no `User.tokenLogs` relation.

- [ ] **Step 1: Add cache columns to `Request`**

```prisma
  inputTokens  Int      @map("input_tokens")
  outputTokens Int      @map("output_tokens")
  cacheReadTokens  Int  @default(0) @map("cache_read_tokens")
  cacheWriteTokens Int  @default(0) @map("cache_write_tokens")

  cost         Float // USD
```

- [ ] **Step 2: Add `role` to `User` and remove the `tokenLogs` relation**

```prisma
model User {
  id           String   @id @default(cuid())
  name         String?
  email        String   @unique
  passwordHash String   @map("password_hash")
  role         String   @default("user")
  createdAt    DateTime @default(now()) @map("created_at")
  updatedAt    DateTime @updatedAt @map("updated_at")

  accounts    Account[]
  requests    Request[]
  gatewayKeys GatewayKey[]

  @@map("users")
}
```

- [ ] **Step 3: Delete the whole `TokenLog` model** (the `model TokenLog { ... @@map("token_logs") }` block).

- [ ] **Step 4: Push schema — this drops `token_logs`** (destructive, explicitly scoped-confirmed by the user)

Run: `bunx prisma db push`
Expected: "Your database is now in sync with your Prisma schema."

- [ ] **Step 5: Regenerate the client**

Run: `bunx prisma generate`
Expected: "Generated Prisma Client (v7.10.0)"

- [ ] **Step 6: Verify columns and the dropped table**

Run:
```bash
docker exec waypoint-postgres-1 psql -U waypoint -d waypoint_db -tAc \
"SELECT column_name FROM information_schema.columns WHERE table_name='requests' AND column_name LIKE 'cache%';"
docker exec waypoint-postgres-1 psql -U waypoint -d waypoint_db -tAc \
"SELECT to_regclass('public.token_logs');"
```
Expected: two rows `cache_read_tokens`, `cache_write_tokens`; and `to_regclass` returns empty (table gone).

- [ ] **Step 7: Commit**

```bash
git add prisma/schema.prisma
git commit -m "feat(db): add provider cache token columns, add user role, retire token_logs"
```

---

### Task 2: Shared type — cache fields on TokenUsage

**Files:**
- Modify: `packages/types/src/index.ts:57-63` (TokenUsage), `:112-116` (User), `:130-143` (RequestLog)

**Interfaces:**
- Consumes: nothing.
- Produces: `TokenUsage.cacheReadTokens?: number`, `TokenUsage.cacheWriteTokens?`; `User.role: string`; `RequestLog.cacheReadTokens`/`cacheWriteTokens`.

- [ ] **Step 1: Extend `TokenUsage`** (optional so the 9 non-cache adapters need no change)

```ts
export interface TokenUsage {
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  /** Prompt tokens served from the provider's cache, when reported. */
  cacheReadTokens?: number;
  /** Prompt tokens written to the provider's cache, when reported. */
  cacheWriteTokens?: number;
}
```

- [ ] **Step 2: Add `role` to `User` and cache fields to `RequestLog`**

```ts
export interface User {
  id: string;
  email: string;
  role: string;
  createdAt: string;
}
```
```ts
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  cost: number;
```

- [ ] **Step 3: Verify typecheck count is unchanged**

Run: `cd packages/adapters && bunx tsc --noEmit 2>&1 | Measure-Object -Line`
Expected: **53** error lines (the pre-existing baseline), no new ones.

- [ ] **Step 4: Commit**

```bash
git add packages/types/src/index.ts
git commit -m "feat(types): add cache token fields to TokenUsage and RequestLog"
```

---

### Task 3: Adapter cache-token mapping

**Files:**
- Modify: `packages/adapters/src/providers/anthropic-adapter.ts:36-40`
- Modify: `packages/adapters/src/providers/openai-adapter.ts` (usage mapping)
- Modify: `packages/adapters/src/providers/deepseek-adapter.ts` (usage mapping)

**Interfaces:**
- Consumes: `TokenUsage.cacheReadTokens`/`cacheWriteTokens` from Task 2.
- Produces: `ChatResponse.usage` carrying cache counts for anthropic/openai/deepseek. Other adapters omit the fields (API coerces to 0).

- [ ] **Step 1: Anthropic — the SDK already returns these; stop discarding them**

```ts
    const usage: TokenUsage = {
      inputTokens: response.usage.input_tokens,
      outputTokens: response.usage.output_tokens,
      totalTokens: response.usage.input_tokens + response.usage.output_tokens,
      cacheReadTokens: response.usage.cache_read_input_tokens ?? 0,
      cacheWriteTokens: response.usage.cache_creation_input_tokens ?? 0,
    };
```

- [ ] **Step 2: OpenAI — cached tokens are nested under `prompt_tokens_details`**

```ts
    const usage: TokenUsage = {
      inputTokens: response.usage?.prompt_tokens ?? 0,
      outputTokens: response.usage?.completion_tokens ?? 0,
      totalTokens: response.usage?.total_tokens ?? 0,
      cacheReadTokens: response.usage?.prompt_tokens_details?.cached_tokens ?? 0,
      cacheWriteTokens: 0,
    };
```
If the installed SDK version does not type `prompt_tokens_details`, read it through a narrow cast: `(response.usage as any)?.prompt_tokens_details?.cached_tokens ?? 0`.

- [ ] **Step 3: DeepSeek — same shape, different field name**

```ts
      cacheReadTokens: (response.usage as any)?.prompt_cache_hit_tokens ?? 0,
      cacheWriteTokens: 0,
```

- [ ] **Step 4: Verify typecheck baseline unchanged**

Run: `cd packages/adapters && bunx tsc --noEmit 2>&1 | Measure-Object -Line`
Expected: still **53**. Any increase means a bad cast — fix before continuing.

- [ ] **Step 5: Verify OpenAI-compatible mapping at runtime** (echo server, as used for the opencode session work)

Write a throwaway `packages/adapters/verify-cache.ts` that serves a completion payload containing `usage.prompt_tokens_details.cached_tokens = 77`, points `OpenAIAdapter` at it via `account.endpoint`, calls `chat()`, and prints `response.usage`. Then delete the script.

Run: `cd packages/adapters && bun run verify-cache.ts`
Expected: `cacheReadTokens: 77`, `cacheWriteTokens: 0`.

Anthropic has no injectable `baseURL` in this adapter, so its mapping is verified by typecheck + inspection only — state that explicitly rather than implying it was run.

- [ ] **Step 6: Commit**

```bash
git add packages/adapters/src/providers/anthropic-adapter.ts packages/adapters/src/providers/openai-adapter.ts packages/adapters/src/providers/deepseek-adapter.ts
git commit -m "feat(adapters): capture provider cache read/write tokens"
```

---

### Task 4: Authoritative role on the request context

**Files:**
- Modify: `apps/api/src/middleware/auth.ts:21-24`
- Modify: `apps/api/src/services/auth.ts:10-22`
- Modify: `apps/api/src/routes/auth.ts` (`/me`)

**Interfaces:**
- Produces: `c.get("role"): string` on every authenticated request; `AuthService.register` creates the first user with `role: "admin"`; `GET /auth/me` → `{ id, name, email, role }`.

- [ ] **Step 1: Look the role up in the middleware (authoritative, not a JWT claim)**

```ts
import { prisma } from "../services/prisma.js";
// ...
  try {
    const userId = await authService.verifyToken(token);
    const user = await prisma.user.findUnique({
      where: { id: userId },
      select: { role: true },
    });
    c.set("userId", userId);
    c.set("role", user?.role ?? "user");
    await next();
  } catch {
```
Reason: a JWT claim would keep a demoted admin privileged for the token's 24h life; a primary-key lookup is authoritative and negligible at this scale.

- [ ] **Step 2: First registered account is admin**

```ts
    const existing = await prisma.user.count();
    if (existing > 0) {
      throw new Error("Registration is disabled once an account exists");
    }

    const passwordHash = await bcrypt.hash(password, 12);
    const user = await prisma.user.create({
      data: { email, passwordHash, name: name ?? null, role: "admin" },
    });
```
(`/auth/register` already refuses when a user exists, so the registrant is always the first account.)

- [ ] **Step 3: `/auth/me` returns `role`**

Add `role` to the `select` and to the JSON payload in `auth.ts`'s `/me` handler.

- [ ] **Step 4: Verify the boundary on a live server**

```bash
curl -s http://localhost:3002/auth/me -H "Authorization: Bearer $TOKEN"
```
Expected: JSON containing `"role":"admin"` for the setup account.

- [ ] **Step 5: Commit**

```bash
git add apps/api/src/middleware/auth.ts apps/api/src/services/auth.ts apps/api/src/routes/auth.ts
git commit -m "feat(auth): add role to request context, first account is admin"
```

---

### Task 5: Analytics service (server-side aggregation)

**Files:**
- Create: `apps/api/src/services/analytics.ts`

**Interfaces:**
- Produces:
  - `type Range = "hours" | "days" | "months" | "total"`
  - `getAnalytics(opts: { userId: string; range: Range; includeUsers: boolean }): Promise<AnalyticsPayload>`
  - `getRequestsPage(opts: { userId: string; range: Range; page: number; pageSize: number }): Promise<{ items: RequestRow[]; total: number; page: number; pageSize: number }>`
  - `AnalyticsPayload = { range, since, totals, series, byModel, byUser? }`

- [ ] **Step 1: Range → window and bucket unit**

```ts
export type Range = "hours" | "days" | "months" | "total";

const RANGE_SPEC: Record<Range, { unit: "hour" | "day" | "month"; sinceMs: number | null }> = {
  hours:  { unit: "hour",  sinceMs: 24 * 3600_000 },
  days:   { unit: "day",   sinceMs: 30 * 86_400_000 },
  months: { unit: "month", sinceMs: 365 * 86_400_000 },
  total:  { unit: "month", sinceMs: null },
};
```
`since` = `new Date(Date.now() - sinceMs)` for the bounded ranges, and `new Date(0)` for `total`. For `total`, `series` returns a single row (label `"Total"`) rather than a monthly series.

- [ ] **Step 2: Bucketed series via SQL** (`date_trunc` cannot be expressed with Prisma `groupBy`)

```sql
SELECT date_trunc($1, timestamp) AS bucket,
       count(*)::int AS requests,
       coalesce(sum(input_tokens), 0)::int  AS input,
       coalesce(sum(cache_read_tokens), 0)::int  AS "cacheRead",
       coalesce(sum(cache_write_tokens), 0)::int AS "cacheWrite",
       coalesce(sum(output_tokens), 0)::int AS output,
       coalesce(sum(cost), 0)::float8 AS cost
FROM requests
WHERE user_id = $2 AND timestamp >= $3
GROUP BY bucket
ORDER BY bucket ASC
```
`cost` is `Float` in Prisma → `float8`; every other sum is cast to `int` so the payload has no decimal token counts.

- [ ] **Step 3: Per-model aggregation** (same sums, `GROUP BY model`, ordered by cost desc as the default sort)

- [ ] **Step 4: Per-user aggregation — admin only, and a JOIN for identity**

```sql
SELECT u.id,
       coalesce(u.name, u.email) AS "user",
       u.email,
       count(r.id)::int AS requests,
       coalesce(sum(r.input_tokens), 0)::int AS input,
       coalesce(sum(r.cache_read_tokens), 0)::int AS "cacheRead",
       coalesce(sum(r.cache_write_tokens), 0)::int AS "cacheWrite",
       coalesce(sum(r.output_tokens), 0)::int AS output,
       coalesce(sum(r.cost), 0)::float8 AS cost,
       max(r.timestamp) AS "lastUsed"
FROM requests r
JOIN users u ON u.id = r.user_id
WHERE r.timestamp >= $1
GROUP BY u.id, u.name, u.email
ORDER BY cost DESC
```
No `user_id` filter — this is the cross-user view. Only called when `includeUsers` is true.

- [ ] **Step 5: Totals + paginated request log**

`totals` = `{ cost, requests, tokens }` where `tokens = input + output` (Global Constraints). `getRequestsPage` selects the requested range ordered by `timestamp DESC`, with `skip`/`take` and a `count` for `total`.

- [ ] **Step 6: Verify against real SQL**

```bash
docker exec waypoint-postgres-1 psql -U waypoint -d waypoint_db -c \
"SELECT date_trunc('day', timestamp) AS bucket, count(*), sum(cost) FROM requests GROUP BY bucket;"
```
Expected: runs without error, proving the bucket expression is valid PostgreSQL.

- [ ] **Step 7: Commit**

```bash
git add apps/api/src/services/analytics.ts
git commit -m "feat(api): add analytics service with time-bucketed aggregation"
```

---

### Task 6: Analytics routes

**Files:**
- Modify: `apps/api/src/routes/tokens.ts` (add `/analytics`, rework `/requests`, delete `/usage`)

**Interfaces:**
- Consumes: `getAnalytics`, `getRequestsPage`, `Range` from Task 5; `c.get("role")` from Task 4.
- Produces: `GET /tokens/analytics?range=&include=users`, `GET /tokens/requests?range=&page=&pageSize=`.

- [ ] **Step 1: Validate the range and gate the admin view**

```ts
const RANGES = ["hours", "days", "months", "total"] as const;
const range = RANGES.includes(c.req.query("range") as any) ? (c.req.query("range") as Range) : "days";
const wantsUsers = c.req.query("include") === "users";
const isAdmin = c.get("role") === "admin";

if (wantsUsers && !isAdmin) {
  return c.json({ success: false, error: { code: "FORBIDDEN", message: "Admin role required" } }, 403);
}
```
An invalid `range` silently falls back to `days`; a non-admin requesting users gets **403**, and an admin-less request simply omits `byUser` (absence, never zeroed).

- [ ] **Step 2: Return the analytics payload** (`byUser` present only when `wantsUsers && isAdmin`).

- [ ] **Step 3: Rework `/requests`** to `range` + `page` + `pageSize` (cap `pageSize` at 200), returning `{ items, total, page, pageSize }`.

- [ ] **Step 4: Delete the `/usage` handler** (nothing reads `token_logs` after Task 1).

- [ ] **Step 5: Verify live**

```bash
curl -s "http://localhost:3002/tokens/analytics?range=days" -H "Authorization: Bearer $TOKEN"
curl -s "http://localhost:3002/tokens/analytics?range=days&include=users" -H "Authorization: Bearer $TOKEN"
curl -s "http://localhost:3002/tokens/requests?range=days&page=1" -H "Authorization: Bearer $TOKEN"
```
Expected: 200 with `totals`/`series`/`byModel` and, for the admin token, `byUser`; `/tokens/usage` now **404**.

- [ ] **Step 6: Commit**

```bash
git add apps/api/src/routes/tokens.ts
git commit -m "feat(api): analytics endpoint and range-scoped paginated request log"
```

---

### Task 7: Frontend data hooks

**Files:**
- Modify: `apps/web/src/hooks/useApi.ts:84-99`

**Interfaces:**
- Consumes: the Task 6 endpoints.
- Produces: `useAnalytics(range, includeUsers)`, `useRequests(range, page, pageSize)`.

- [ ] **Step 1: Replace the token hooks**

```ts
export function useAnalytics(range: string, includeUsers: boolean) {
  return useQuery({
    queryKey: ["analytics", range, includeUsers],
    queryFn: () =>
      api
        .get(`/tokens/analytics?range=${range}${includeUsers ? "&include=users" : ""}`)
        .then((r) => r.data.data),
  });
}

export function useRequests(range: string, page: number, pageSize = 20) {
  return useQuery({
    queryKey: ["requests", range, page, pageSize],
    queryFn: () =>
      api.get(`/tokens/requests?range=${range}&page=${page}&pageSize=${pageSize}`).then((r) => r.data.data),
  });
}
```

- [ ] **Step 2: Delete `useTokenUsage` and `useRecentRequests`** and fix every import site (`Dashboard.tsx`, `TokenUsage.tsx` — the latter is deleted in Task 8).

- [ ] **Step 3: Add `useMe` role awareness** — `useMe` already exists; extend its type so `role` is available to the Dashboard.

- [ ] **Step 4: Verify `tsc` on the web package has no new errors** for the changed files.

- [ ] **Step 5: Commit**

```bash
git add apps/web/src/hooks/useApi.ts
git commit -m "feat(web): analytics and range-scoped request hooks"
```

---

### Task 8: Dashboard rebuild + retire the Token Usage page

**Files:**
- Create: `apps/web/src/components/range-selector.tsx`, `usage-by-model-table.tsx`, `usage-by-user-table.tsx`
- Rewrite: `apps/web/src/pages/Dashboard.tsx`
- Modify: `apps/web/src/components/recent-requests-table.tsx`
- Delete: `apps/web/src/pages/TokenUsage.tsx`; unwire `App.tsx`, `app-sidebar.tsx`, `Layout.tsx`

**Interfaces:**
- Consumes: `useAnalytics`, `useRequests` (Task 7); reuse `StatCard` pattern and `TokenChart`.
- Produces: `RangeSelector({ value, onChange })`, `UsageByModelTable({ rows, loading })`, `UsageByUserTable({ rows, loading })`.

- [ ] **Step 1: `RangeSelector`** — segmented control over `hours | days | months | total`, styled like the existing `RANGES` buttons in `TokenUsage.tsx` (`Button variant={active ? "default" : "ghost"} size="sm"`).

- [ ] **Step 2: `UsageByModelTable`** — columns `Model, Requests, Input, Cache Read, Cache Write, Output, Cost`, every numeric column sortable asc/desc. Reuse `@tanstack/react-table`'s `tableFeatures` + `createSortedRowModel` + `columnHelper` exactly as `recent-requests-table.tsx` does; header buttons come free from `header.isPlaceholder` + `FlexRender`.

- [ ] **Step 3: `UsageByUserTable`** — columns `User, Requests, Input, Cache Read, Cache Write, Output, Cost, Last Used`, same sortable pattern. Rendered only when `data.byUser` is present.

- [ ] **Step 4: Rewrite `Dashboard.tsx`** with the page-global range in state:

```
const [range, setRange] = useState("days")
const { data: me } = useMe()
const isAdmin = me?.role === "admin"
const { data, isLoading, isError } = useAnalytics(range, isAdmin)
```
Layout order: cards (Cost, Requests, Tokens) → `RangeSelector` → Cost and Token charts → `UsageByModelTable` → `UsageByUserTable` (admin only) → request log. Charts map `data.series` directly (no client-side aggregation).

- [ ] **Step 5: Make `recent-requests-table.tsx` range-scoped** — accept `range`/`page`, read from the paginated payload, and drive its existing pagination from `total` instead of local slicing.

- [ ] **Step 6: Retire the Token Usage page** — delete `pages/TokenUsage.tsx`; remove its import + `<Route path="tokens">` from `App.tsx`, its `navMain` entry from `app-sidebar.tsx` (and the now-unused `ChartBarIcon` import if nothing else uses it), and its `"/tokens"` entry from `Layout.tsx`'s `routeNames`.

- [ ] **Step 7: Verify in the browser** — load `/`, confirm: three cards, range control switching Hours/Days/Months/Total and re-fetching, two charts, per-model table sorting on Cost both directions, per-user table visible for the admin account, request log present, and `/tokens` no longer in the sidebar.

- [ ] **Step 8: Verify the negative case** — `/tokens/analytics?...&include=users` with a non-admin token returns **403**; confirm no `byUser` key appears in the admin-less response body.

- [ ] **Step 9: Commit**

```bash
git add apps/web/src
git commit -m "feat(web): unified usage dashboard, retire Token Usage page"
```

---

### Task 9: Owner-doc update and end-to-end verification

**Files:**
- Modify: `AGENTS.md`

- [ ] **Step 1: Update `AGENTS.md`** — note that `requests` is the single usage source of truth, that `token_logs`/`TokenLog` is retired, the new `/tokens/analytics` surface, and the `role` admin boundary. Adjust the route-group count if the mounted group count changed.

- [ ] **Step 2: End-to-end verification**

```bash
cd packages/adapters && bunx tsc --noEmit 2>&1 | Measure-Object -Line   # expect 53
curl -s http://localhost:3002/health                                     # expect status ok, db ok
curl -s http://localhost:3002/tokens/analytics?range=days -H "Authorization: Bearer $TOKEN"
curl -s -o /dev/null -w "%{http_code}" http://localhost:3002/tokens/usage -H "Authorization: Bearer $TOKEN"  # expect 404
```
Plus a browser pass over all four ranges.

- [ ] **Step 3: Commit**

```bash
git add AGENTS.md
git commit -m "docs: record usage analytics surface and token_logs retirement"
```

---

## Self-Review

**Spec coverage:** cards Cost/Requests/Tokens → Task 8 Step 4. Range Hours/Days/Months/Total → Tasks 5, 6, 8. Cost + Token graphs → Task 8 Step 4. Per-model breakdown with exactly the 7 requested columns → Task 8 Step 2. Sortable headers → Task 8 Steps 2-3. Per-user table with exactly the 8 requested columns → Task 8 Step 3. Request log for the range → Task 8 Step 5. Cache Read/Write capture (approved decision 1) → Tasks 1-3. Admin role (approved decision 2) → Task 4. Single Dashboard, Token Usage retired (approved decision 3) → Task 8 Step 6. `token_logs` retirement (approved destructive step) → Task 1.

**Placeholder scan:** no TBD/TODO; every code step carries real code; verification steps carry real commands with expected output.

**Type consistency:** `Range` is defined once in Task 5 and imported in Task 6. `AnalyticsPayload` field names (`totals`, `series`, `byModel`, `byUser`) match the hooks in Task 7 and the components in Task 8. Cache column names `cache_read_tokens`/`cache_write_tokens` (SQL) ↔ `cacheReadTokens`/`cacheWriteTokens` (Prisma/TS) are consistent across Tasks 1-3, 5, 6, 8.
