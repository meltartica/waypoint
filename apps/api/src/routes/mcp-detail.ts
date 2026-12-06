/**
 * Routes that answer for ONE server: its tool list, and its OAuth sign-in.
 *
 * Both live in their own file, mounted at the TOP of `mcpRoutes` before the public
 * `/:slug` handler, because route order is load-bearing here: Hono dispatches to the
 * first pattern that matches, and `/oauth/callback` declared after the wildcard would
 * be read as a slug named "oauth".
 *
 * The callback is deliberately UNAUTHENTICATED: the browser arrives from the
 * authorization server with no dashboard session. What authenticates it is the
 * single-use `state` row, which is why the state is a database row and not a cookie.
 */
import { Hono } from "hono";
import { authMiddleware } from "../middleware/auth.js";
import { requirePermission } from "../middleware/roles.js";
import {
  callbackUrl,
  completeMcpOAuth,
  consoleReturnUrl,
  startMcpOAuth,
} from "../services/mcp-oauth.js";
import { originFromRequest } from "../services/mcp-oauth-urls.js";
import { prisma } from "../services/prisma.js";
import { initializeServer, listServerTools } from "../services/mcp.js";
import { toRecord } from "./mcp-schema.js";

export const mcpDetailRoutes = new Hono();

/**
 * Begin the flow and return the URL for the browser to open.
 *
 * A POST rather than a GET: the response is a URL to navigate to, and a GET here
 * would be a link a browser could preload or a proxy could cache.
 */
mcpDetailRoutes.post("/:id/oauth/start", authMiddleware, requirePermission("mcp.manage"), async (c) => {
  try {
    /*
     * The callback is built from the request's own origin, not from a compose default.
     * A deployment on `console.example.com` that never set `CONSOLE_ORIGIN` used to
     * register `http://localhost:3000/api/mcp/oauth/callback` - the operator's phone
     * then went looking for a gateway on its own loopback.
     */
    const url = await startMcpOAuth({
      serverId: c.req.param("id") as string,
      userId: c.get("userId") as string,
      redirectUri: callbackUrl(
        process.env,
        originFromRequest({
          host: c.req.header("host"),
          proto: c.req.header("x-forwarded-proto"),
        }),
      ),
    });
    return c.json({ success: true, data: { url } });
  } catch (err: any) {
    return c.json(
      {
        success: false,
        error: {
          code: "OAUTH_START_FAILED",
          // Discovery failures are the common case here (no protected-resource
          // metadata, no registration endpoint), and each message says which.
          message: err?.message ?? "Could not start the sign-in",
        },
      },
      400,
    );
  }
});

/**
 * The authorization server's redirect target.
 *
 * Always answers with a redirect into the dashboard, never with JSON: this URL is
 * opened by a browser, and a JSON body here is a dead end the operator cannot get
 * out of. The reason travels in the query string as a short code, not a message,
 * so nothing a third party said ends up rendered as dashboard text.
 */
mcpDetailRoutes.get("/oauth/callback", async (c) => {
  const state = c.req.query("state") ?? "";
  const code = c.req.query("code") ?? "";
  const error = c.req.query("error");

  // The browser is on whichever origin served this callback, so that is where it goes
  // back to - the same rule as the registered URL, so the two cannot disagree.
  const here = originFromRequest({
    host: c.req.header("host"),
    proto: c.req.header("x-forwarded-proto"),
  });

  if (error) return c.redirect(consoleReturnUrl("oauth=denied", here));
  if (!state || !code) return c.redirect(consoleReturnUrl("oauth=error&reason=missing_code", here));

  try {
    const { serverId } = await completeMcpOAuth({ state, code });
    return c.redirect(consoleReturnUrl(`oauth=connected&server=${encodeURIComponent(serverId)}`, here));
  } catch (err: any) {
    // `reason` is a code, not the message: the message can quote the authorization
    // server's response body, and this lands in a URL.
    const reason = /state/i.test(err?.message ?? "") ? "bad_state" : "exchange_failed";
    return c.redirect(consoleReturnUrl(`oauth=error&reason=${reason}`, here));
  }
});

/**
 * The tools one server exposes, for the dashboard's sheet.
 *
 * A separate call from the list endpoint on purpose: listing tools means a real
 * `initialize` + `tools/list` round trip (a spawned process, for a local server),
 * while the list must stay fast. The count in the list is cached from the last
 * health check; this is the on-demand detail.
 *
 * `inputSchema` is passed through as the server declared it rather than reshaped:
 * JSON Schema is the wire format, and a normalised copy would drift from what a
 * model is actually offered.
 */
mcpDetailRoutes.get("/:id/tools", authMiddleware, requirePermission("mcp.view"), async (c) => {
  const row = await prisma.mcpServer.findFirst({
    where: { id: c.req.param("id") as string, userId: c.get("userId") as string },
  });
  if (!row) {
    return c.json({ success: false, error: { code: "NOT_FOUND", message: "Server not found" } }, 404);
  }

  try {
    const record = toRecord(row);
    const init = await initializeServer(record);
    const initError = init.body?.error as { message?: string } | undefined;
    if (initError) {
      return c.json(
        { success: false, error: { code: "HANDSHAKE_FAILED", message: initError.message ?? "initialize failed" } },
        502,
      );
    }

    const listed = await listServerTools(record);
    const listError = listed.body?.error as { message?: string } | undefined;
    if (listError) {
      return c.json(
        { success: false, error: { code: "TOOLS_FAILED", message: listError.message ?? "tools/list failed" } },
        502,
      );
    }

    const raw = (listed.body?.result as { tools?: unknown } | undefined)?.tools;
    if (!Array.isArray(raw)) {
      // Reachable, answered, but not with a tools list. Saying so beats rendering
      // an empty sheet, which reads as "this server has no tools".
      return c.json(
        { success: false, error: { code: "TOOLS_FAILED", message: "server did not return a tools list" } },
        502,
      );
    }

    const tools = raw
      .filter((t): t is Record<string, unknown> => typeof t === "object" && t !== null)
      .map((t) => ({
        name: typeof t.name === "string" ? t.name : "",
        description: typeof t.description === "string" ? t.description : "",
        inputSchema: t.inputSchema ?? null,
      }))
      .filter((t) => t.name.length > 0);

    return c.json({ success: true, data: { tools } });
  } catch (err: any) {
    return c.json(
      { success: false, error: { code: "UNREACHABLE", message: err?.message ?? "unreachable" } },
      502,
    );
  }
});
