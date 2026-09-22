import { Hono } from "hono";
import { z } from "zod";
import { authMiddleware } from "../middleware/auth.js";
import { prisma } from "../services/prisma.js";
import {
  callMcpServer,
  initializeServer,
  listServerTools,
  PROTOCOL_VERSION,
  type JsonRpcMessage,
  type McpServerRecord,
} from "../services/mcp.js";

export const mcpRoutes = new Hono();

const toRecord = (row: any): McpServerRecord => ({
  id: row.id,
  name: row.name,
  slug: row.slug,
  transport: row.transport,
  command: row.command,
  args: row.args,
  env: row.env,
  url: row.url,
  enabled: row.enabled,
});

/** Lowercase, url-safe, no leading/trailing dashes. */
const slugSchema = z
  .string()
  .min(1)
  .max(64)
  .regex(/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/, "Use lowercase letters, numbers and dashes only");

/**
 * Public streamable-HTTP MCP endpoint.
 *
 * Contract taken from the MCP 2025-11-25 transports spec:
 *  - one endpoint serves POST (client→server) and GET (server→client stream)
 *  - POST requires Accept to include BOTH application/json and text/event-stream
 *  - a JSON-RPC *request* gets 200 (JSON); a *notification/response* gets 202 with no body
 *  - GET returns 405 when server-initiated streams are unsupported (not an error)
 */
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

const serverSchema = z.object({
  name: z.string().min(1).max(100),
  slug: slugSchema,
  transport: z.enum(["stdio", "http"]),
  command: z.string().min(1).optional(),
  args: z.array(z.string()).optional(),
  env: z.record(z.string(), z.string()).optional(),
  url: z.string().url().optional(),
  enabled: z.boolean().default(true),
});

mcpRoutes.get("/", authMiddleware, async (c) => {
  const userId = c.get("userId") as string;
  const servers = await prisma.mcpServer.findMany({
    where: { userId },
    orderBy: { createdAt: "asc" },
  });
  return c.json({
    success: true,
    data: servers.map((s) => ({ ...s, endpoint: `/mcp/${s.slug}` })),
  });
});

mcpRoutes.post("/", authMiddleware, async (c) => {
  const userId = c.get("userId") as string;
  const parsed = serverSchema.safeParse(await c.req.json().catch(() => null));

  if (!parsed.success) {
    return c.json({ success: false, error: { code: "VALIDATION_ERROR", message: parsed.error.message } }, 400);
  }

  const { transport, command, url } = parsed.data;
  if (transport === "stdio" && !command) {
    return c.json(
      { success: false, error: { code: "VALIDATION_ERROR", message: "stdio transport requires a command" } },
      400,
    );
  }
  if (transport === "http" && !url) {
    return c.json(
      { success: false, error: { code: "VALIDATION_ERROR", message: "http transport requires a url" } },
      400,
    );
  }

  // Slug collisions are reported rather than silently suffixed.
  const existing = await prisma.mcpServer.findUnique({ where: { slug: parsed.data.slug } });
  if (existing) {
    return c.json(
      { success: false, error: { code: "SLUG_TAKEN", message: `Slug "${parsed.data.slug}" is already in use` } },
      409,
    );
  }

  const created = await prisma.mcpServer.create({ data: { userId, ...parsed.data } });
  return c.json({ success: true, data: { ...created, endpoint: `/mcp/${created.slug}` } });
});

mcpRoutes.patch("/:id", authMiddleware, async (c) => {
  const userId = c.get("userId") as string;
  const id = c.req.param("id");

  const existing = await prisma.mcpServer.findFirst({ where: { id, userId } });
  if (!existing) {
    return c.json({ success: false, error: { code: "NOT_FOUND", message: "Server not found" } }, 404);
  }

  const body = await c.req.json().catch(() => ({}));

  if (typeof body.slug === "string" && body.slug !== existing.slug) {
    const parsedSlug = slugSchema.safeParse(body.slug);
    if (!parsedSlug.success) {
      return c.json({ success: false, error: { code: "VALIDATION_ERROR", message: parsedSlug.error.message } }, 400);
    }
    const clash = await prisma.mcpServer.findUnique({ where: { slug: body.slug } });
    if (clash) {
      return c.json(
        { success: false, error: { code: "SLUG_TAKEN", message: `Slug "${body.slug}" is already in use` } },
        409,
      );
    }
  }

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
    },
  });

  return c.json({ success: true, data: { ...updated, endpoint: `/mcp/${updated.slug}` } });
});

mcpRoutes.delete("/:id", authMiddleware, async (c) => {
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
mcpRoutes.post("/:id/probe", authMiddleware, async (c) => {
  const userId = c.get("userId") as string;
  const id = c.req.param("id");

  const row = await prisma.mcpServer.findFirst({ where: { id, userId } });
  if (!row) {
    return c.json({ success: false, error: { code: "NOT_FOUND", message: "Server not found" } }, 404);
  }

  try {
    const record = toRecord(row);
    const init = await initializeServer(record);
    const tools = await listServerTools(record);
    return c.json({ success: true, data: { initialize: init.body, tools: tools.body } });
  } catch (err: any) {
    return c.json({ success: false, error: { code: "PROBE_FAILED", message: err?.message ?? "probe failed" } }, 502);
  }
});
