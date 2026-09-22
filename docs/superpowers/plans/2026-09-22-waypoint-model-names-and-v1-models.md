# Model Names and /v1/models Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use `executing-plans` to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Show models.dev display names in the usage-by-model breakdown, and implement a spec-compliant `GET /v1/models` authenticated by a gateway key.

**Architecture:** The price sync additionally stores each model's models.dev `name`, and usage aggregation joins it in. Model discovery is served from the models the user has actually synced onto their active accounts, exposed through a new gateway-key auth middleware.

**Tech Stack:** Bun, Hono, Prisma 7 + `@prisma/adapter-pg`, PostgreSQL 16, OpenAI-compatible REST.

## Global Constraints

- **No test framework.** Verify with `curl`, `psql`, `bunx tsc --noEmit`, browser, or throwaway scripts.
- **Typecheck baseline:** `packages/adapters` stays exactly **53** errors. `apps/api` pre-existing total was **168**; assert no new errors in touched files.
- **Prices/units:** ModelPrice values remain USD per 1,000,000 tokens. This change adds a display name only.
- **`/v1/models` id must be the exact string the caller passes back to `/v1/chat/completions`** — that is the OpenAI contract.
- **Never leak key material.** `keyHash` is never returned; only `keyPrefix` is.
- Import extensions use `.js` even in TS.

---

## File Structure

**Create**
- `apps/api/src/middleware/gateway-key.ts` — validates `Authorization: Bearer sk_…` against `GatewayKey.keyHash`.

**Modify**
- `prisma/schema.prisma` — `ModelPrice.name String?`.
- `apps/api/src/services/pricing.ts` — sync + persist `name`; expose a name lookup.
- `apps/api/src/services/analytics.ts` — join display name into `byModel`.
- `apps/api/src/routes/models.ts` (new) — `GET /v1/models`.
- `apps/api/src/index.ts` — mount it.
- `apps/web/src/components/usage-by-model-table.tsx` — render name over id.
- `AGENTS.md` — record the endpoint and auth.

---

### Task 1: Persist models.dev display names

**Files:** Modify `prisma/schema.prisma`, `apps/api/src/services/pricing.ts`

**Interfaces — Produces:** `ModelPrice.name: string | null`; `SyncReport` unchanged.

- [ ] **Step 1: Add the column**

```prisma
model ModelPrice {
  id         String   @id @default(cuid())
  provider   String
  model      String
  name       String?
  input      Float
  ...
```

- [ ] **Step 2: `db push` + `generate`**, then verify:
```bash
docker exec waypoint-postgres-1 psql -U waypoint -d waypoint_db -tAc \
"SELECT column_name FROM information_schema.columns WHERE table_name='model_prices' AND column_name='name';"
```
Expected: `name`.

- [ ] **Step 3: Save the name during sync.** In `syncPrices`, read `entry.name` and include it in both the `update` and `create` payloads (`name: entry.name ?? null`). Add `name?: string` to the `CatalogModel` interface.

- [ ] **Step 4: Verify** — `bun run prices:sync`, then:
```bash
docker exec waypoint-postgres-1 psql -U waypoint -d waypoint_db -tAc \
"SELECT count(*) FILTER (WHERE name IS NOT NULL) || ' of ' || count(*) FROM model_prices;"
```
Expected: most rows named (models.dev names most models).

- [ ] **Step 5: Commit** — `feat(db): store models.dev display names on model prices`

---

### Task 2: Gateway-key auth middleware

**Files:** Create `apps/api/src/middleware/gateway-key.ts`

**Interfaces — Produces:** `gatewayKeyMiddleware(c, next)` setting `c.set("gatewayKey", { id, userId, allowedModels })`, or `401`.

- [ ] **Step 1: Implement**, mirroring how `gateway-keys.ts` already hashes:

```ts
import type { Context, Next } from "hono";
import { createHash } from "node:crypto";
import { prisma } from "../services/prisma.js";

/**
 * Validates a client-facing gateway key (`Authorization: Bearer sk_...`).
 * Separate from `authMiddleware`, which validates a dashboard JWT.
 */
export async function gatewayKeyMiddleware(c: Context, next: Next) {
  const header = c.req.header("Authorization");
  if (!header?.startsWith("Bearer ")) {
    return c.json({ error: { message: "Missing bearer token", type: "invalid_request_error", code: "invalid_api_key" } }, 401);
  }

  const hash = createHash("sha256").update(header.slice(7)).digest("hex");
  const key = await prisma.gatewayKey.findFirst({
    where: { keyHash: hash, active: true },
    select: { id: true, userId: true, allowedModels: true, expiresAt: true },
  });

  if (!key || (key.expiresAt && key.expiresAt.getTime() < Date.now())) {
    return c.json({ error: { message: "Invalid API key provided", type: "invalid_request_error", code: "invalid_api_key" } }, 401);
  }

  c.set("gatewayKey", key);
  await next();
}
```

The error body deliberately follows OpenAI's error envelope, not Waypoint's `{success:false}` shape, because this is an OpenAI-compatible surface.

- [ ] **Step 2: Verify** — with no `Authorization` header and with a bogus key, both must return **401** with that JSON body.

- [ ] **Step 3: Commit** — `feat(api): gateway key auth middleware for OpenAI-compatible routes`

---

### Task 3: `GET /v1/models`

**Files:** Create `apps/api/src/routes/models.ts`; modify `apps/api/src/index.ts`

**Interfaces — Consumes:** `gatewayKeyMiddleware` (Task 2), `ModelPrice` (Task 1).

- [ ] **Step 1: Implement the list**, sourced from the models on the key owner's active accounts:

```ts
modelsRoutes.get("/models", gatewayKeyMiddleware, async (c) => {
  const { userId, allowedModels } = c.get("gatewayKey");

  const accounts = await prisma.account.findMany({
    where: { userId, active: true },
    select: { provider: true, models: true },
  });

  // provider -> model ids, deduped across accounts of the same provider
  const byProvider = new Map<string, Set<string>>();
  for (const a of accounts) {
    const list = Array.isArray(a.models) ? (a.models as string[]) : [];
    const set = byProvider.get(a.provider) ?? new Set<string>();
    for (const m of list) if (typeof m === "string") set.add(m);
    byProvider.set(a.provider, set);
  }

  // A key restricted to specific models only sees those.
  const allow = allowedModels === "all" || !Array.isArray(allowedModels) ? null : new Set(allowedModels as string[]);

  const rows: { id: string; provider: string }[] = [];
  for (const [provider, set] of byProvider) {
    for (const model of set) {
      if (allow && !allow.has(model)) continue;
      rows.push({ id: model, provider });
    }
  }

  const prices = await prisma.modelPrice.findMany({
    where: { OR: rows.map((r) => ({ provider: PROVIDER_MAP[r.provider] ?? r.provider, model: r.id })) },
  });
  const priceIndex = new Map(prices.map((p) => [`${p.provider}:${p.model}`, p]));

  const data = rows.map((r) => {
    const mapped = PROVIDER_MAP[r.provider] ?? r.provider;
    const price = priceIndex.get(`${mapped}:${r.id}`);
    return {
      id: r.id,                 // exactly what the client sends back
      object: "model" as const,
      created: Math.floor(Date.now() / 1000),
      owned_by: r.provider,     // the Waypoint provider that serves it
      ...(price?.name ? { name: price.name } : {}),
      ...(price
        ? {
            pricing: {
              prompt: String(price.input),
              completion: String(price.output),
              cache_read: String(price.cacheRead),
              cache_write: String(price.cacheWrite),
            },
          }
        : {}),
    };
  });

  return c.json({ object: "list", data });
});
```

`PROVIDER_MAP` must be exported from `pricing.ts` for this.

- [ ] **Step 2: Mount** `app.route("/v1", modelsRoutes);` (route-group count stays the same — `/v1` already exists).

- [ ] **Step 3: Verify with a real key.** Create one via the admin API (`POST /v1/gateway-keys` with the JWT), then:
```bash
curl -s http://localhost:3002/v1/models -H "Authorization: Bearer sk_..."
```
Expected: `{"object":"list","data":[{"id":"deepseek-v4.1-flash","object":"model",...,"owned_by":"opencode_go",...}]}`. Assert every `data[].id` is a model the account list contains, the response has `object: "list"`, and each entry has `id`/`object`/`created`/`owned_by`.

- [ ] **Step 4: Commit** — `feat(api): OpenAI-compatible GET /v1/models from configured accounts`

---

### Task 4: Show the display name in Usage by Model

**Files:** Modify `apps/api/src/services/analytics.ts`, `apps/web/src/components/usage-by-model-table.tsx`

- [ ] **Step 1: Add the name to `ModelRow`** and populate it by joining `ModelPrice` on the mapped provider + model id (reuse `PROVIDER_MAP`; fall back to no name when unmapped).

- [ ] **Step 2: Render** — primary line is the name when present, else the id; the id stays underneath in small muted text so it remains copyable.

- [ ] **Step 3: Verify in the browser** — the row for `deepseek-v4.1-flash` shows the models.dev name with the id beneath.

- [ ] **Step 4: Commit** — `feat(web): show models.dev display names in usage by model`

---

### Task 5: Docs + end-to-end

- [ ] **Step 1:** `AGENTS.md` — document `GET /v1/models` (gateway-key auth, accounts-sourced, OpenAI shape + `pricing`/`name` extensions) and the `ModelPrice.name` column.
- [ ] **Step 2:** End-to-end: sync populates names; `/v1/models` 401 without a key, 200 with one; usage-by-model shows names; adapters typecheck still 53; `/health` ok.
- [ ] **Step 3: Commit** — `docs: record /v1/models and model display names`

---

## Self-Review

**Spec coverage:** display name from models.dev (decision 1) → Tasks 1, 4. `/v1/models` from configured accounts (decision 2) → Task 3. Gateway-key auth (decision 3) → Tasks 2, 3.

**Placeholder scan:** no TBD; code steps carry real code; verification carries exact commands and expected output.

**Type consistency:** `ModelPrice.name` is `string | null` in Prisma and surfaced as an optional `name` in both `/v1/models` entries and `ModelRow`. `PROVIDER_MAP` is defined in `pricing.ts` and imported by `models.ts` and `analytics.ts`. The gateway-key middleware sets `gatewayKey`, read as `c.get("gatewayKey")`.
