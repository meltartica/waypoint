# Model Price Sync Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use `subagent-driven-development` or `executing-plans` to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Replace Waypoint's hardcoded per-provider cost table with real per-model pricing synced from models.dev, provider-aware (including opencode), cache-aware, and honest about unknown models.

**Architecture:** A `ModelPrice` table holds a models.dev snapshot `(provider, model) → {input, output, cacheRead, cacheWrite}` in USD per 1M tokens. A pricing service syncs it on demand and resolves a price for a routed request; the request path stops inventing rates and records `unpriced` when the catalog has nothing.

**Tech Stack:** Bun, Hono, Prisma 7 + `@prisma/adapter-pg`, PostgreSQL 16, React 19, Vite, TanStack Query.

## Global Constraints

- **No test framework.** Verification is `curl`, `psql`, `bunx tsc --noEmit`, or a throwaway script. Do not add Jest/Vitest.
- **Typecheck baseline:** `packages/adapters` has **53 pre-existing errors** (shared `Account` type gap). It must stay **53**. `apps/api` and `apps/web` have pre-existing errors too; assert no *new* ones in touched files.
- **Prices are USD per 1,000,000 tokens** — models.dev's unit. Do not rescale.
- **Never invent a price.** No fallback rate. Unknown ⇒ cost `0` + `unpriced = true`.
- **Never double-charge cache.** Cache-inside-input providers (OpenAI-style) charge `(input − cacheRead)`; cache-outside-input providers (Anthropic-style) charge `input` whole. See Task 2.
- **Historical rows are not rewritten.** Only newly routed requests get catalog pricing.
- **Import extensions:** local imports use `.js` even in TS.

---

## File Structure

**Create**
- `apps/api/src/services/pricing.ts` — models.dev sync, provider mapping, `priceFor`, `computeCost`. One responsibility: turning tokens into USD.
- `apps/api/src/routes/prices.ts` — admin-only `POST /prices/sync`, plus `GET /prices` coverage report.
- `prisma/sync-prices.ts` — root script entry (`bun run prices:sync`).

**Modify**
- `prisma/schema.prisma` — add `ModelPrice`; add `Request.unpriced`.
- `apps/api/src/services/provider.ts` — delete `estimateCost` + its table; use the pricing service.
- `apps/api/src/index.ts` — mount the prices router.
- `packages/types/src/index.ts` — `RequestLog.unpriced`.
- `apps/web/src/components/recent-requests-table.tsx` — mark unpriced rows.
- `apps/web/src/pages/Dashboard.tsx` — unpriced count hint next to Cost.
- `AGENTS.md` — record the pricing surface.

---

### Task 1: Schema — ModelPrice + unpriced flag

**Files:** Modify `prisma/schema.prisma`

**Interfaces — Produces:** `ModelPrice` (`provider`, `model`, `input`, `output`, `cacheRead`, `cacheWrite`, `source`, `syncedAt`, unique on `[provider, model]`); `Request.unpriced: boolean`.

- [ ] **Step 1: Add the model**

```prisma
model ModelPrice {
  id         String   @id @default(cuid())
  provider   String
  model      String
  input      Float
  output     Float
  cacheRead  Float    @default(0)
  cacheWrite Float    @default(0)
  source     String   @default("models.dev")
  syncedAt   DateTime @updatedAt

  @@unique([provider, model])
  @@map("model_prices")
}
```

- [ ] **Step 2: Add the flag to `Request`** alongside `cost`:

```prisma
  cost         Float // USD
  unpriced     Boolean @default(false) // true when no catalog price matched
```

- [ ] **Step 3: Push + generate**

Run: `bunx prisma db push && bunx prisma generate`
Expected: "Your database is now in sync" then "Generated Prisma Client".

- [ ] **Step 4: Verify**

```bash
docker exec waypoint-postgres-1 psql -U waypoint -d waypoint_db -tAc \
"SELECT column_name FROM information_schema.columns WHERE table_name='requests' AND column_name='unpriced';"
docker exec waypoint-postgres-1 psql -U waypoint -d waypoint_db -tAc "SELECT to_regclass('public.model_prices');"
```
Expected: `unpriced`, `model_prices`.

- [ ] **Step 5: Commit** — `feat(db): add model_prices table and requests.unpriced flag`

---

### Task 2: Pricing service

**Files:** Create `apps/api/src/services/pricing.ts`

**Interfaces — Produces:**
- `type PriceRow = { provider: string; model: string; input: number; output: number; cacheRead: number; cacheWrite: number }`
- `syncPrices(): Promise<SyncReport>` where `SyncReport = { fetched: number; providers: {waypoint: string; modelsDev: string | null; models: number}[]; inserted: number; updated: number }`
- `priceFor(provider: string, model: string): Promise<PriceRow | null>`
- `computeCost(price: PriceRow | null, provider: string, usage: {inputTokens; outputTokens; cacheReadTokens; cacheWriteTokens}): { cost: number; unpriced: boolean }`

- [ ] **Step 1: Provider mapping + cache-in-input classification**

```ts
/** Waypoint provider -> models.dev provider id. null = not in the catalog. */
const PROVIDER_MAP: Record<string, string | null> = {
  openai: "openai",
  anthropic: "anthropic",
  google: "google",
  mistral: "mistral",
  groq: "groq",
  deepseek: "deepseek",
  xiaomi_mimo: "xiaomi",
  opencode_zen: "opencode",
  opencode_go: "opencode-go",
  deepseek_web: null,
  github_copilot: null,
  github_codex: null,
};

/** Providers whose reported input tokens ALREADY include cached tokens. */
const CACHE_INSIDE_INPUT = new Set(["openai", "deepseek", "groq", "mistral", "xiaomi_mimo"]);
```

The mapping must be **calibrated against the live catalog** in Step 2 — if `opencode`/`opencode-go`/`xiaomi` are not real models.dev ids, correct them there and record what was found.

- [ ] **Step 2: Sync** — download `https://models.dev/api.json`, iterate `provider.models[model].cost`, upsert into `ModelPrice`, and return the coverage report. Skip entries with **no `cost` key** (models.dev omits it for free/unpriced models) but count them. Use `prisma.modelPrice.upsert` keyed on the `[provider, model]` unique. Must print per-provider resolved/unresolved so gaps are visible.

- [ ] **Step 3: Lookup with documented precedence**

```ts
export async function priceFor(provider: string, model: string) {
  const mapped = PROVIDER_MAP[provider] ?? null;
  if (!mapped) return null;
  // 1. exact, 2. bare model after the last "/" (catalog ids are often "<lab>/<model>")
  const bare = model.includes("/") ? model.slice(model.lastIndexOf("/") + 1) : model;
  return (
    (await prisma.modelPrice.findUnique({ where: { provider_model: { provider: mapped, model } } })) ??
    (await prisma.modelPrice.findUnique({ where: { provider_model: { provider: mapped, model: bare } } })) ??
    null
  );
}
```

- [ ] **Step 4: Cost maths — the double-charge guard**

```ts
export function computeCost(price, provider, usage) {
  if (!price) return { cost: 0, unpriced: true };
  const M = 1_000_000;
  const cacheRead = usage.cacheReadTokens ?? 0;
  const cacheWrite = usage.cacheWriteTokens ?? 0;
  const billedInput = CACHE_INSIDE_INPUT.has(provider)
    ? Math.max(0, usage.inputTokens - cacheRead) // cached tokens are already inside input
    : usage.inputTokens;                        // Anthropic reports them separately
  const cost =
    (billedInput * price.input +
      usage.outputTokens * price.output +
      cacheRead * price.cacheRead +
      cacheWrite * price.cacheWrite) / M;
  return { cost, unpriced: false };
}
```

- [ ] **Step 5: Verify the maths with a throwaway probe** — assert, for a price of `{input:3, output:15, cacheRead:0.3, cacheWrite:3.75}` and usage `{inputTokens:1000, outputTokens:100, cacheReadTokens:400, cacheWriteTokens:0}`:
  - Anthropic-style provider ⇒ `(1000*3 + 100*15 + 400*0.3)/1e6 = 0.004620`
  - OpenAI-style provider ⇒ `((1000-400)*3 + 100*15 + 400*0.3)/1e6 = 0.003420`
  - `null` price ⇒ `{cost: 0, unpriced: true}`

  Run, assert, delete the script.

- [ ] **Step 6: Commit** — `feat(api): model pricing service with cache-aware cost maths`

---

### Task 3: Replace the hardcoded cost table

**Files:** Modify `apps/api/src/services/provider.ts`

**Interfaces — Consumes:** `priceFor`, `computeCost` (Task 2).

- [ ] **Step 1: Delete `estimateCost` and its `costs` record entirely.** No fallback rate may remain.

- [ ] **Step 2: Price at request time**, before `prisma.request.create`:

```ts
    const price = await priceFor(response.provider, response.model);
    const { cost, unpriced } = computeCost(price, response.provider, response.usage);
```
and in the create payload replace `cost: this.estimateCost(...)` with `cost, unpriced,`.

- [ ] **Step 3: Verify on a live request** — route a request whose model exists in the catalog and confirm `requests.cost` matches `tokens × catalog rate`, `unpriced = false`; route an unknown model and confirm `cost = 0, unpriced = true`.

- [ ] **Step 4: Commit** — `feat(api): cost requests from the synced catalog instead of a hardcoded table`

---

### Task 4: Sync surfaces

**Files:** Create `apps/api/src/routes/prices.ts`, `prisma/sync-prices.ts`; modify `apps/api/src/index.ts`, `package.json`

**Interfaces — Consumes:** `syncPrices` (Task 2).

- [ ] **Step 1: Admin-only router**

```ts
pricesRoutes.use("*", authMiddleware);

pricesRoutes.post("/sync", async (c) => {
  if (c.get("role") !== "admin") {
    return c.json({ success: false, error: { code: "FORBIDDEN", message: "Admin role required" } }, 403);
  }
  const report = await syncPrices();
  return c.json({ success: true, data: report });
});

pricesRoutes.get("/", async (c) => {
  const prices = await prisma.modelPrice.findMany({ orderBy: [{ provider: "asc" }, { model: "asc" }] });
  return c.json({ success: true, data: prices });
});
```

- [ ] **Step 2: Mount** `app.route("/prices", pricesRoutes);` in `apps/api/src/index.ts` (bump the documented route-group count to 8 in `AGENTS.md`).

- [ ] **Step 3: Root script** — `prisma/sync-prices.ts` calling `syncPrices()`, printing the coverage report, with `"prices:sync": "bun run prisma/sync-prices.ts"` added to root `package.json` scripts.

- [ ] **Step 4: Verify** — `bun run prices:sync` prints per-provider coverage including whether opencode resolved; `POST /prices/sync` returns 403 without an admin token and 200 with one; `GET /prices` lists rows.

- [ ] **Step 5: Commit** — `feat(api): admin price-sync endpoint and prices:sync script`

---

### Task 5: Surface unpriced requests

**Files:** Modify `packages/types/src/index.ts`, `apps/web/src/components/recent-requests-table.tsx`, `apps/web/src/pages/Dashboard.tsx`

- [ ] **Step 1:** add `unpriced: boolean` to `RequestLog` and to the request-log row interface; render a muted `unpriced` badge instead of `$0.0000` for those rows.
- [ ] **Step 2:** add `unpriced: number` to the analytics totals (a `count(*) FILTER (WHERE unpriced)` in the existing totals query) and show an "N unpriced" hint under the Cost card so a low total is never silently wrong.
- [ ] **Step 3: Verify in the browser** — an unpriced request shows the badge; the Cost card hint appears only when the count is non-zero.
- [ ] **Step 4: Commit** — `feat(web): mark unpriced requests and surface the count`

---

### Task 6: Docs + end-to-end

**Files:** Modify `AGENTS.md`

- [ ] **Step 1:** document `ModelPrice`, the sync surfaces, the provider mapping, and the cache-in-input rule.
- [ ] **Step 2: End-to-end:** `bun run prices:sync` (records opencode coverage), priced vs unpriced live request both correct, `bunx tsc --noEmit` on `packages/adapters` still **53**, `/health` ok, dashboard renders.
- [ ] **Step 3: Commit** — `docs: record model pricing surface`

---

## Self-Review

**Spec coverage:** DB table storage (decision 1) → Task 1. Unpriced ⇒ 0 + marker (decision 2) → Tasks 1, 2, 3, 5. History untouched (decision 3) → no task rewrites `requests.cost`. Sync surface B → Task 4. Cache-aware cost → Task 2 Step 4. Provider-aware incl. opencode → Task 2 Steps 1-2.

**Placeholder scan:** no TBD; code steps carry real code; verification steps carry real commands and expected values.

**Type consistency:** `computeCost(price, provider, usage)` returns `{cost, unpriced}` and is consumed that way in Task 3. `priceFor` returns `PriceRow | null` everywhere. `unpriced` is a boolean in Prisma, in `RequestLog`, and in the analytics totals as a count — named `unpriced` in all three.
