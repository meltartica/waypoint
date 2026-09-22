# Chat Markers + MCP Gateway Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use `executing-plans` to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** (a) Replace QuickChat's fake timer-driven "Thinking…" indicator with real shadcn `Marker` status rows driven by actual stream events, and (b) add an MCP gateway that proxies registered local MCP servers out as public streamable-HTTP endpoints at a customizable `/mcp/<slug>` URL.

**Architecture:** QuickChat switches to the streaming endpoint that already exists server-side, rendering each `StreamEvent` as a `Marker` (status, tool call, done). For MCP, a `McpServer` table holds each registered server (stdio command+args+env, or an upstream HTTP URL) with a user-editable unique slug; a proxy route speaks the streamable-HTTP JSON-RPC contract to the upstream and re-serves it at `/mcp/<slug>`.

**Tech Stack:** Bun, Hono, Prisma 7, React 19, shadcn/ui (`marker`, `spinner`), `@modelcontextprotocol/sdk` or raw JSON-RPC over stdio.

## Global Constraints

- **No test framework.** Verify with `curl`, throwaway scripts, `bunx tsc --noEmit`, browser.
- **Typecheck baselines:** `packages/adapters` = **57** (53 pre-existing `Account` errors + 4 from the new `stream()` methods). `apps/api` has pre-existing Hono `TS2769` errors. A new error of any other class is a defect.
- **Everything uses standard shadcn components.** Add via the CLI (New York style, Zinc), never hand-roll. `Marker` and `Spinner` are not yet installed.
- **MCP streamable-HTTP contract (from the 2025-11-25 spec, not from memory):**
  - One endpoint serves both `POST` and `GET`.
  - `POST` requires `Accept` to include **both** `application/json` and `text/event-stream`.
  - JSON-RPC **requests** → `200` with `application/json` or `text/event-stream`; **notifications/responses** → `202 Accepted` with no body.
  - `GET` opens a server→client SSE stream, or returns **`405`** when unsupported.
  - Notifications must have **no** `id`; requests must have one.
  - `MCP-Protocol-Version` and `Mcp-Session-Id` headers; `Last-Event-ID` for resumption.
- **Spawning processes is privileged.** Only a command a user explicitly registered in the DB is ever executed; a command is never accepted from a request path. This must be documented.
- Import extensions use `.js` even in TS.

---

## File Structure

**Create**
- `apps/api/src/services/mcp.ts` — MCP registry: spawn/connect, JSON-RPC exchange over stdio or HTTP, lifecycle + cleanup.
- `apps/api/src/routes/mcp.ts` — `/mcp/:slug` streamable-HTTP endpoint (POST/GET) + JWT-gated CRUD for the dashboard.
- `apps/web/src/pages/Mcp.tsx` — dashboard page to register/edit servers and copy each `/mcp/<slug>` URL.
- `apps/web/src/components/marker-row.tsx` — thin wrapper rendering a `Marker` for one chat event.

**Modify**
- `prisma/schema.prisma` — `McpServer` model.
- `apps/api/src/index.ts` — mount the MCP router.
- `apps/web/src/pages/QuickChat.tsx` — real streaming + `Marker` status rows.
- `apps/web/src/App.tsx`, `components/app-sidebar.tsx`, `components/Layout.tsx` — add the MCP page.
- `apps/web/src/hooks/useApi.ts` — MCP hooks.
- `AGENTS.md` — document both.

---

### Task 1: Install the shadcn components

**Files:** `apps/web/src/components/ui/{marker,spinner}.tsx`

- [ ] **Step 1:** Confirm the registry/`components.json` state, then add via CLI:
  `cd apps/web && bunx shadcn@latest add marker spinner`
  Expected: files created under `components/ui/`, existing components untouched. If the CLI wants to overwrite anything, stop and diff first.
- [ ] **Step 2:** Verify exports exist: `Marker`, `MarkerIcon`, `MarkerContent`, `markerVariants`; `Spinner`.
- [ ] **Step 3:** Verify shadcn's `shimmer` utility is present or added (the docs say it ships with the `shadcn` package); if absent, note it rather than hand-rolling CSS.
- [ ] **Step 4: Commit** — `feat(web): add shadcn marker and spinner components`

---

### Task 2: Real streaming in QuickChat

**Files:** Modify `apps/web/src/pages/QuickChat.tsx`

**Interfaces — Consumes:** `POST /v1/chat/completions` with `stream: true` (SSE, already implemented server-side).

- [ ] **Step 1:** Replace the `api.post` call with a `fetch` that reads the SSE body incrementally. Parse `data:` frames, accumulate `delta.content`, and handle `tool_calls` fragments by `index`.
- [ ] **Step 2:** Delete the `THINKING_STEPS` timer component entirely — real events replace it. Note in a comment that it was a fake indicator.
- [ ] **Step 3:** Keep the existing `Bubble`/`MessageScroller` structure; assistant text should update in place as deltas arrive rather than appearing all at once.
- [ ] **Step 4: Verify** — a prompt visibly streams token-by-token in the browser (assert via DOM polling that the bubble text grows over multiple reads), and no leftover timer remains in the file.
- [ ] **Step 5: Commit** — `feat(web): stream QuickChat responses instead of buffering`

---

### Task 3: Marker-based event rows

**Files:** Create `apps/web/src/components/marker-row.tsx`; modify `QuickChat.tsx`

- [ ] **Step 1:** Render a `Marker` per event kind, using variants per the component's own docs:
  - streaming text in progress → `Marker` with `role="status"` + `Spinner` in `MarkerIcon` + `MarkerContent` using the `shimmer` class
  - a tool call → `Marker` with a tool icon, `MarkerIcon` + `MarkerContent` naming the tool
  - completion → `Marker variant="border"` carrying model + tokens + latency
  - a date/section break → `Marker variant="separator"`
- [ ] **Step 2:** Respect the documented accessibility rules: `role="status"` only for live updates; **never** `role="separator"` on a labelled divider; `MarkerIcon` is `aria-hidden` already so `MarkerContent` carries meaning.
- [ ] **Step 3: Verify in the browser** — while streaming, a `role="status"` marker with a `Spinner` is present; after completion it is replaced by the bordered summary marker; tool calls (when tools are used) render their own marker.
- [ ] **Step 4: Commit** — `feat(web): render stream events as markers in QuickChat`

---

### Task 4: MCP registry

**Files:** Create `apps/api/src/services/mcp.ts`; modify `prisma/schema.prisma`

**Interfaces — Produces:**
```prisma
model McpServer {
  id        String   @id @default(cuid())
  userId    String
  name      String
  slug      String   @unique          // the /mcp/<slug> path segment
  transport String                    // "stdio" | "http"
  command   String?                   // stdio only
  args      Json?                     // stdio only
  env       Json?                     // stdio only
  url       String?                   // http only
  enabled   Boolean  @default(true)
  createdAt DateTime @default(now())
  updatedAt DateTime @updatedAt
  @@map("mcp_servers")
}
```
- [ ] **Step 1:** Add the model; `db push` + `generate`; verify the table exists.
- [ ] **Step 2:** Implement `callMcpServer(server, message)`: for `stdio`, spawn the registered command with `stdio: ["pipe","pipe","pipe"]`, write one JSON-RPC line, read the matching response by `id`, and **always** kill the process (`finally`) so a request cannot leak children. For `http`, POST to `server.url` forwarding `Accept`, `MCP-Protocol-Version` and echoing `Mcp-Session-Id`.
- [ ] **Step 3:** Add `initialize` handshake support so a client's first call is proxied correctly, and a `listTools` helper for the dashboard to show what a server exposes.
- [ ] **Step 4: Verify** — against a trivial registered stdio server (e.g. `npx -y @modelcontextprotocol/server-everything` or a local echo script), assert `initialize` and `tools/list` return valid JSON-RPC results and that no child processes remain after the call (`tasklist`/`ps` check).
- [ ] **Step 5: Commit** — `feat(api): MCP server registry with stdio and http transports`

---

### Task 5: `/mcp/:slug` streamable-HTTP endpoint

**Files:** Create `apps/api/src/routes/mcp.ts`; modify `apps/api/src/index.ts`

- [ ] **Step 1: `POST /mcp/:slug`.** Look up the server by slug + enabled. Proxy the JSON-RPC message upstream and reply per spec: request → `200` (JSON), notification/response (no `id`) → **`202`** with no body. Validate `Accept` includes both media types, else `406`.
- [ ] **Step 2: `GET /mcp/:slug`.** Open an SSE stream only if the upstream supports server-initiated messages; otherwise return **`405`** — that is the spec's prescribed response, not an error.
- [ ] **Step 3: Unknown/disabled slug** → `404` with a JSON-RPC error body.
- [ ] **Step 4: JWT-gated CRUD** for the dashboard: list/create/update/delete, with slug validation (lowercase, url-safe, unique — reject collisions with a clear error rather than silently suffixing).
- [ ] **Step 5: Verify with raw curl** — `initialize` over POST returns a valid JSON-RPC result; a notification returns 202; a bad slug returns 404; `GET` returns 405 or an SSE stream as appropriate. Assert the response is valid JSON-RPC (`jsonrpc:"2.0"`, matching `id`).
- [ ] **Step 6: Commit** — `feat(api): streamable-HTTP MCP endpoint at /mcp/:slug`

---

### Task 6: Dashboard MCP page

**Files:** Create `apps/web/src/pages/Mcp.tsx`; modify `App.tsx`, `app-sidebar.tsx`, `Layout.tsx`, `hooks/useApi.ts`

- [ ] **Step 1:** Build the page from standard shadcn parts (`Card`, `Table`, `Dialog`, `Form`/`Field`, `Input`, `Select`, `Switch`, `Badge`, `Button`, `Alert`). One row per server: name, transport, slug, enabled, and a copy button for the full `/mcp/<slug>` URL.
- [ ] **Step 2:** Add a create/edit dialog with transport-conditional fields (command/args/env for stdio; url for http), slug input with validation feedback.
- [ ] **Step 3:** Show a prominent disclosure that stdio servers execute local processes with the API's privileges.
- [ ] **Step 4:** Wire route + sidebar entry + page title, mirroring existing pages.
- [ ] **Step 5: Verify in the browser** — register a server, see it in the table, copy its URL, toggle enabled, delete it. Assert the URL is exactly `/mcp/<slug>`.
- [ ] **Step 6: Commit** — `feat(web): MCP server management page`

---

### Task 7: Docs + end-to-end

- [ ] **Step 1:** `AGENTS.md` — record the MCP gateway, the `/mcp/<slug>` contract and its spec-mandated responses, the slug rules, and the process-execution caveat; note QuickChat now streams with `Marker` rows.
- [ ] **Step 2: End-to-end** — QuickChat streams visibly; MCP `initialize` + `tools/list` round-trip through `/mcp/<slug>`; no orphaned child processes; typecheck baselines unchanged (`packages/adapters` = 57); `/health` ok.
- [ ] **Step 3: Commit** — `docs: record MCP gateway and chat markers`

---

## Self-Review

**Spec coverage:** Marker in QuickChat → Tasks 1-3. Real streaming (removing the fake indicator) → Task 2. MCP gateway proxy at customizable `/mcp/<slug>` → Tasks 4-5. Standard shadcn throughout → Tasks 1, 3, 6. Registered-only spawn + documented privilege → Tasks 4, 6.

**Placeholder scan:** no TBD; the MCP response codes are quoted from the spec; verification steps name exact assertions.

**Type consistency:** `McpServer.slug` is the single source of the URL segment, used by Task 5's route and Task 6's UI. `callMcpServer(server, message)` is produced in Task 4 and consumed in Task 5. Chat `StreamEvent` names (`text`/`tool_call`/`usage`/`done`) match what `chatStream` yields, consumed in Tasks 2-3.
