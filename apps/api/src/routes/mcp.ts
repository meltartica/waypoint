import { Hono } from "hono";
import { authMiddleware } from "../middleware/auth.js";
import { requirePermission } from "../middleware/roles.js";
import { prisma } from "../services/prisma.js";
import {
  callMcpServer,
  checkServerHealth,
  initializeServer,
  listServerTools,
  PROTOCOL_VERSION,
  STATUS_TTL_MS,
  type JsonRpcMessage,
} from "../services/mcp.js";
import { serverSchema, slugSchema, toRecord, publicServer, authProblem } from "./mcp-schema.js";
import { mcpDetailRoutes } from "./mcp-detail.js";
import { Prisma } from "@prisma/client";

export const mcpRoutes = new Hono();

/* Mounted FIRST: `GET /oauth/callback` declared after the public `/:slug` wildcard
 * would be read as a slug named "oauth" and answered by the gateway proxy. */
mcpRoutes.route("/", mcpDetailRoutes);

/**
 * Public streamable-HTTP MCP endpoint.
 *
 * Contract taken from the MCP 2025-11-25 transports spec:
 *  - one endpoint serves POST (client→server) and GET (server→client stream)
 *  - POST requires Accept to include BOTH application/json and text/event-stream
 *  - a JSON-RPC *request* gets 200 (JSON); a *notification/response* gets 202 with no body
 *  - GET returns 405 when server-initiated streams are unsupported (not an error)
 */
/**
 * Check every server, concurrently.
 *
 * **Registered BEFORE `POST /:slug`, and that ordering is load-bearing.** Hono
 * dispatches to the first route matching a pattern, so with the wildcard first
 * this path was treated as a slug named "check-all" and answered `406 Not
 * Acceptable` by the public gateway handler — the dashboard endpoint never ran.
 * Hono prefers a static segment over a param only when it is declared first, so
 * moving this above `/:slug` is the fix, not a workaround.
 *
 * Bounded by `Promise.allSettled` so one hung server cannot block the rest or
 * reject the batch — a status sweep that fails wholesale is useless precisely
 * when something is broken.
 */
mcpRoutes.post("/check-all", authMiddleware, requirePermission("mcp.view"), async (c) => {
  const userId = c.get("userId") as string;
  const rows = await prisma.mcpServer.findMany({ where: { userId } });

  const results = await Promise.allSettled(
    rows.map(async (row) => {
      const health = await checkServerHealth(toRecord(row));
      await prisma.mcpServer.update({
        where: { id: row.id },
        data: {
          status: health.ok ? "ok" : "error",
          statusMessage: health.message,
          toolCount: health.toolCount,
          lastCheckedAt: new Date(),
        },
      });
      return { id: row.id, slug: row.slug, ...health };
    }),
  );

  return c.json({
    success: true,
    data: {
      checked: results.length,
      ok: results.filter((r) => r.status === "fulfilled" && r.value.ok).length,
      failed: results.filter((r) => r.status === "fulfilled" && !r.value.ok).length,
    },
  });
});

/* ── Public MCP gateway (registered last: these wildcards match ANY slug) ── */
mcpRoutes.post("/:slug", async (c) => {
  const slug = c.req.param("slug");

  const accept = c.req.header("Accept") ?? "";
  // The spec requires the client to accept both media types.
  if (!accept.includes("application/json") || !accept.includes("text/event-stream")) {
    return c.json(
      {
        jsonrpc: "2.0",
        id: null,
        error: {
          code: -32600,
          message: "Accept header must include application/json and text/event-stream",
        },
      },
      406,
    );
  }

  const row = await prisma.mcpServer.findUnique({ where: { slug } });
  if (!row || !row.enabled) {
    return c.json(
      { jsonrpc: "2.0", id: null, error: { code: -32601, message: `No enabled MCP server for slug "${slug}"` } },
      404,
    );
  }

  let message: JsonRpcMessage;
  try {
    message = (await c.req.json()) as JsonRpcMessage;
  } catch {
    return c.json({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } }, 400);
  }

  const sessionId = c.req.header("mcp-session-id");

  try {
    const { body, sessionId: newSession } = await callMcpServer(toRecord(row), message, sessionId);

    const headers: Record<string, string> = { "MCP-Protocol-Version": PROTOCOL_VERSION };
    if (newSession) headers["Mcp-Session-Id"] = newSession;

    // A notification or response carries no id and produces no reply.
    if (message.id === undefined || message.id === null) {
      if (newSession) c.header("Mcp-Session-Id", newSession);
      c.header("MCP-Protocol-Version", PROTOCOL_VERSION);
      return c.body(null, 202);
    }

    if (!body) {
      return c.json(
        { jsonrpc: "2.0", id: message.id, error: { code: -32603, message: "Upstream returned no response" } },
        502,
      );
    }

    for (const [k, v] of Object.entries(headers)) c.header(k, v);
    return c.json(body);
  } catch (err: any) {
    return c.json(
      { jsonrpc: "2.0", id: message.id ?? null, error: { code: -32603, message: err?.message ?? "Upstream error" } },
      502,
    );
  }
});

// GET opens a server→client stream. This gateway proxies per-request, so it
// does not hold long-lived upstream streams and correctly reports 405.
mcpRoutes.get("/:slug", async (c) => {
  const slug = c.req.param("slug");
  const row = await prisma.mcpServer.findUnique({ where: { slug } });

  if (!row || !row.enabled) {
    return c.json(
      { jsonrpc: "2.0", id: null, error: { code: -32601, message: `No enabled MCP server for slug "${slug}"` } },
      404,
    );
  }

  return c.json(
    { jsonrpc: "2.0", id: null, error: { code: -32601, message: "This endpoint does not offer a server-initiated stream" } },
    405,
  );
});

// ─── Dashboard CRUD (JWT) ────────────────────────────────────────────

mcpRoutes.get("/", authMiddleware, requirePermission("mcp.view"), async (c) => {
  const userId = c.get("userId") as string;
  const servers = await prisma.mcpServer.findMany({
    where: { userId },
    orderBy: { createdAt: "asc" },
  });

  /*
   * Refresh stale health in the BACKGROUND and return immediately.
   *
   * Two reasons this is not awaited:
   *
   *  1. A stdio check spawns a process and can take seconds. Blocking the list on
   *     it would make the MCP page as slow as its slowest server.
   *  2. A hanging server would otherwise hang the page.
   *
   * The window matters: without it, every page load re-probes every server, so a
   * dashboard left open on auto-refresh would spawn processes continuously.
   * Stale results are reused until STATUS_TTL_MS passes.
   */
  const now = Date.now();
  const stale = servers.filter(
    (s) => !s.lastCheckedAt || now - s.lastCheckedAt.getTime() > STATUS_TTL_MS,
  );

  if (stale.length > 0) {
    void Promise.allSettled(
      stale.map(async (row) => {
        const health = await checkServerHealth(toRecord(row));
        await prisma.mcpServer.update({
          where: { id: row.id },
          data: {
            status: health.ok ? "ok" : "error",
            statusMessage: health.message,
            toolCount: health.toolCount,
            lastCheckedAt: new Date(),
          },
        });
      }),
    ).catch(() => {
      // Best-effort: a failed sweep must never break the list.
    });
  }

  return c.json({
    success: true,
    // `publicServer` (never the raw row): `auth` is a token or password.
    data: servers.map((s) =>
      publicServer(s, !s.lastCheckedAt || now - s.lastCheckedAt.getTime() > STATUS_TTL_MS),
    ),
  });
});

mcpRoutes.post("/", authMiddleware, requirePermission("mcp.manage"), async (c) => {
  const userId = c.get("userId") as string;
  const parsed = serverSchema.safeParse(await c.req.json().catch(() => null));

  if (!parsed.success) {
    return c.json({ success: false, error: { code: "VALIDATION_ERROR", message: parsed.error.message } }, 400);
  }

  const { transport, command, url } = parsed.data;
  if (transport === "stdio" && !command) {
    return c.json({ success: false, error: { code: "VALIDATION_ERROR", message: "stdio transport requires a command" } }, 400);
  }
  if (transport === "http" && !url) {
    return c.json({ success: false, error: { code: "VALIDATION_ERROR", message: "http transport requires a url" } }, 400);
  }
  /*
   * Credentials belong to a request to another machine. A stdio server is a local
   * process that receives its secrets through `env`, so accepting `auth` here would
   * store a token nobody sends.
   */
  const authIssue = authProblem(parsed.data.auth, transport);
  if (authIssue) {
    return c.json({ success: false, error: { code: "VALIDATION_ERROR", message: authIssue } }, 400);
  }

  // Slug collisions are reported rather than silently suffixed.
  const existing = await prisma.mcpServer.findUnique({ where: { slug: parsed.data.slug } });
  if (existing) {
    return c.json(
      { success: false, error: { code: "SLUG_TAKEN", message: `Slug "${parsed.data.slug}" is already in use` } },
      409,
    );
  }

  const created = await prisma.mcpServer.create({
    data: {
      userId,
      ...parsed.data,
      // SQL NULL, not JSON `null`: Prisma distinguishes them and only one means
      // "no credentials".
      ...(parsed.data.auth ? { auth: parsed.data.auth as Prisma.InputJsonValue } : { auth: Prisma.DbNull }),
    },
  });

  return c.json({ success: true, data: publicServer(created) });
});

mcpRoutes.patch("/:id", authMiddleware, requirePermission("mcp.manage"), async (c) => {
  const userId = c.get("userId") as string;
  const id = c.req.param("id");

  const existing = await prisma.mcpServer.findFirst({ where: { id, userId } });
  if (!existing) {
    return c.json({ success: false, error: { code: "NOT_FOUND", message: "Server not found" } }, 404);
  }

  const body = await c.req.json().catch(() => ({}));

  /*
   * Validate what the CREATE path validates.
   *
   * PATCH previously checked only `slug`, so an edit could write a blank name or
   * a transport the create schema rejects — the two paths disagreed on what a
   * valid server is. Fields that are present are checked; absent ones are left
   * alone, so a partial update stays partial.
   */
  const merged = {
    name: typeof body.name === "string" ? body.name : existing.name,
    slug: typeof body.slug === "string" ? body.slug : existing.slug,
    transport: typeof body.transport === "string" ? body.transport : existing.transport,
    command: typeof body.command === "string" ? body.command : existing.command,
    url: typeof body.url === "string" ? body.url : existing.url,
  };

  const check = serverSchema.safeParse({
    name: merged.name,
    slug: merged.slug,
    transport: merged.transport,
    ...(merged.command ? { command: merged.command } : {}),
    ...(merged.url ? { url: merged.url } : {}),
  });
  if (!check.success) {
    return c.json({ success: false, error: { code: "VALIDATION_ERROR", message: check.error.message } }, 400);
  }

  /*
   * Credentials are validated on their own, because PATCH may change them without
   * repeating the connection fields. `null` is an instruction ("forget the
   * token"), not a value, so it is not handed to the schema.
   */
  const authIssue = authProblem(body.auth, merged.transport);
  if (authIssue) {
    return c.json({ success: false, error: { code: "VALIDATION_ERROR", message: authIssue } }, 400);
  }

  if (typeof body.slug === "string" && body.slug !== existing.slug) {
    const clash = await prisma.mcpServer.findUnique({ where: { slug: body.slug } });
    if (clash) {
      return c.json(
        { success: false, error: { code: "SLUG_TAKEN", message: `Slug "${body.slug}" is already in use` } },
        409,
      );
    }
  }

  /*
   * Changing the connection invalidates the stored health.
   *
   * A green status was earned by the OLD command/args/env/url, so keeping it
   * would show "Reachable" for a configuration nothing has ever tested — the
   * exact false confidence the status column exists to prevent. Cleared to null
   * (rendered grey, "Not checked") and re-checked on the next page load.
   *
   * A rename or a toggle does NOT clear it: those cannot change reachability.
   */
  const connectionChanged =
    (typeof body.command === "string" && body.command !== existing.command) ||
    (Array.isArray(body.args) && JSON.stringify(body.args) !== JSON.stringify(existing.args)) ||
    (body.env != null && JSON.stringify(body.env) !== JSON.stringify(existing.env)) ||
    (typeof body.url === "string" && body.url !== existing.url);

  const updated = await prisma.mcpServer.update({
    where: { id },
    data: {
      ...(typeof body.name === "string" ? { name: body.name } : {}),
      ...(typeof body.slug === "string" ? { slug: body.slug } : {}),
      ...(typeof body.command === "string" ? { command: body.command } : {}),
      ...(Array.isArray(body.args) ? { args: body.args } : {}),
      ...(body.env && typeof body.env === "object" ? { env: body.env } : {}),
      ...(typeof body.url === "string" ? { url: body.url } : {}),
      ...(typeof body.enabled === "boolean" ? { enabled: body.enabled } : {}),
      ...(typeof body.invocable === "boolean" ? { invocable: body.invocable } : {}),
      /*
       * Three states. Absent keeps the stored credential, `null` forgets it
       * (`DbNull`, because a plain null is JSON null to Prisma and leaves the
       * token in force), and an object replaces it.
       */
      ...(body.auth === null
        ? { auth: Prisma.DbNull }
        : body.auth
          ? { auth: body.auth as Prisma.InputJsonValue }
          : {}),
      ...(connectionChanged || body.auth !== undefined
        ? { status: null, statusMessage: null, toolCount: null, lastCheckedAt: null }
        : {}),
    },
  });

  return c.json({ success: true, data: publicServer(updated) });
});

mcpRoutes.delete("/:id", authMiddleware, requirePermission("mcp.manage"), async (c) => {
  const userId = c.get("userId") as string;
  const id = c.req.param("id");

  const existing = await prisma.mcpServer.findFirst({ where: { id, userId } });
  if (!existing) {
    return c.json({ success: false, error: { code: "NOT_FOUND", message: "Server not found" } }, 404);
  }

  await prisma.mcpServer.delete({ where: { id } });
  return c.json({ success: true, data: { id } });
});

// Probe a server: initialize + tools/list, for the dashboard.
mcpRoutes.post("/:id/probe", authMiddleware, requirePermission("mcp.manage"), async (c) => {
  const userId = c.get("userId") as string;
  const id = c.req.param("id");

  const row = await prisma.mcpServer.findFirst({ where: { id, userId } });
  if (!row) {
    return c.json({ success: false, error: { code: "NOT_FOUND", message: "Server not found" } }, 404);
  }

  try {
    const record = toRecord(row);
    const health = await checkServerHealth(record);

    // Persist so the table shows status without re-probing, and so a failure
    // survives a page refresh instead of vanishing with the request.
    const updated = await prisma.mcpServer.update({
      where: { id },
      data: {
        status: health.ok ? "ok" : "error",
        statusMessage: health.message,
        toolCount: health.toolCount,
        lastCheckedAt: new Date(),
      },
    });

    // The raw handshake payload is still returned for the detail view; the
    // caller needs it to see WHAT the server said, not just pass/fail.
    return c.json({
      success: true,
      data: {
        ok: health.ok,
        message: health.message,
        toolCount: health.toolCount,
        server: publicServer(updated),
      },
    });
  } catch (err: any) {
    return c.json({ success: false, error: { code: "PROBE_FAILED", message: err?.message ?? "probe failed" } }, 502);
  }
});
