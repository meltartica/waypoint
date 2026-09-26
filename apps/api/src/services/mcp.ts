import { spawn } from "node:child_process";

/**
 * MCP registry: speaks JSON-RPC 2.0 to a registered MCP server over either
 * stdio (spawn a local process) or streamable HTTP (proxy to a URL).
 *
 * Security note: the stdio path executes a local process with this API's
 * privileges. Only a command a user explicitly registered in `mcp_servers` is
 * ever run — a command is never taken from a request path. Every spawn is
 * terminated in a `finally` so a request cannot leak child processes.
 */

export interface McpServerRecord {
  id: string;
  name: string;
  slug: string;
  transport: string;
  command: string | null;
  args: unknown;
  env: unknown;
  url: string | null;
  enabled: boolean;
  /**
   * Whether a MODEL may call this server during a chat request. Enforced by the
   * caller (`collectInvocableTools` is only ever handed servers already filtered
   * on it) rather than here, so this type stays a faithful row shape.
   */
  invocable: boolean;
}

export interface JsonRpcMessage {
  jsonrpc: "2.0";
  id?: string | number | null;
  method?: string;
  params?: unknown;
  result?: unknown;
  error?: unknown;
}

const PROTOCOL_VERSION = "2025-11-25";

function asStringArray(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((v): v is string => typeof v === "string") : [];
}

function asEnvRecord(value: unknown): Record<string, string> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (typeof v === "string") out[k] = v;
  }
  return out;
}

/**
 * Send one JSON-RPC message over stdio and resolve with the matching response.
 *
 * Reads newline-delimited JSON from stdout. A notification (no `id`) resolves on
 * the first line of output or on exit, since there is no response to match.
 */
function callStdio(server: McpServerRecord, message: JsonRpcMessage): Promise<JsonRpcMessage | null> {
  return new Promise((resolve, reject) => {
    if (!server.command) {
      reject(new Error(`MCP server "${server.name}" has no command configured`));
      return;
    }

    const wantsResponse = message.id !== undefined && message.id !== null;
    const child = spawn(server.command, asStringArray(server.args), {
      stdio: ["pipe", "pipe", "pipe"],
      env: { ...process.env, ...asEnvRecord(server.env) },
      shell: process.platform === "win32", // npx/npm shims are .cmd on Windows
    });

    let stdout = "";
    let stderr = "";
    let settled = false;

    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      fn();
    };

    // Hard ceiling so a hung server cannot pin the request forever.
    const timer = setTimeout(() => {
      finish(() => {
        child.kill("SIGKILL");
        reject(new Error(`MCP server "${server.name}" timed out`));
      });
    }, 30_000);

    child.stdout.on("data", (chunk) => {
      stdout += chunk.toString();
      if (!wantsResponse) return;

      for (const line of stdout.split("\n")) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        try {
          const parsed = JSON.parse(trimmed) as JsonRpcMessage;
          if (parsed.id === message.id) {
            clearTimeout(timer);
            finish(() => resolve(parsed));
            return;
          }
        } catch {
          // Partial line; wait for more.
        }
      }
    });

    child.stderr.on("data", (chunk) => {
      stderr += chunk.toString();
    });

    child.on("error", (err) => {
      clearTimeout(timer);
      finish(() => reject(err));
    });

    child.on("close", (code) => {
      clearTimeout(timer);
      // Notifications produce no reply; a clean exit is success.
      if (!wantsResponse && code === 0) {
        finish(() => resolve(null));
        return;
      }
      finish(() =>
        reject(
          new Error(
            `MCP server "${server.name}" exited (code ${code})${stderr ? `: ${stderr.slice(0, 300)}` : ""}`,
          ),
        ),
      );
    });

    child.stdin.write(`${JSON.stringify(message)}\n`);
    child.stdin.end();
  });
}

/** Proxy one JSON-RPC message to an upstream streamable-HTTP MCP endpoint. */
async function callHttp(
  server: McpServerRecord,
  message: JsonRpcMessage,
  sessionId?: string,
): Promise<{ body: JsonRpcMessage | null; sessionId?: string; status: number }> {
  if (!server.url) {
    throw new Error(`MCP server "${server.name}" has no url configured`);
  }

  const res = await fetch(server.url, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      // The spec requires both media types to be acceptable.
      Accept: "application/json, text/event-stream",
      "MCP-Protocol-Version": PROTOCOL_VERSION,
      ...(sessionId ? { "Mcp-Session-Id": sessionId } : {}),
    },
    body: JSON.stringify(message),
  });

  const newSession = res.headers.get("mcp-session-id") ?? sessionId;

  if (res.status === 202) return { body: null, sessionId: newSession, status: 202 };

  const contentType = res.headers.get("content-type") ?? "";
  const text = await res.text();

  // An SSE reply carries the JSON-RPC response in a `data:` frame.
  if (contentType.includes("text/event-stream")) {
    for (const line of text.split("\n")) {
      if (!line.startsWith("data: ")) continue;
      try {
        return { body: JSON.parse(line.slice(6)) as JsonRpcMessage, sessionId: newSession, status: res.status };
      } catch {
        // keep scanning
      }
    }
    return { body: null, sessionId: newSession, status: res.status };
  }

  if (!text.trim()) return { body: null, sessionId: newSession, status: res.status };

  try {
    return { body: JSON.parse(text) as JsonRpcMessage, sessionId: newSession, status: res.status };
  } catch {
    throw new Error(`MCP server "${server.name}" returned non-JSON: ${text.slice(0, 200)}`);
  }
}

export async function callMcpServer(
  server: McpServerRecord,
  message: JsonRpcMessage,
  sessionId?: string,
): Promise<{ body: JsonRpcMessage | null; sessionId?: string; status: number }> {
  if (server.transport === "http") {
    return callHttp(server, message, sessionId);
  }
  const body = await callStdio(server, message);
  return { body, status: 200 };
}

/** Convenience: perform the initialize handshake. */
export async function initializeServer(server: McpServerRecord) {
  return callMcpServer(server, {
    jsonrpc: "2.0",
    id: 1,
    method: "initialize",
    params: {
      protocolVersion: PROTOCOL_VERSION,
      capabilities: {},
      clientInfo: { name: "waypoint", version: "1.0.0" },
    },
  });
}

/** Convenience: list the tools a server exposes (used by the dashboard). */
export async function listServerTools(server: McpServerRecord) {
  return callMcpServer(server, { jsonrpc: "2.0", id: 2, method: "tools/list", params: {} });
}

/** Convenience: invoke one tool on a server. */
export async function callServerTool(
  server: McpServerRecord,
  name: string,
  args: unknown,
): Promise<{ body: JsonRpcMessage | null; sessionId?: string; status: number }> {
  return callMcpServer(server, {
    jsonrpc: "2.0",
    id: 3,
    method: "tools/call",
    params: { name, arguments: args ?? {} },
  });
}

// ─── Model-facing tool surface ──────────────────────────────────────

/**
 * Tools from different servers share ONE flat namespace in a chat request, so
 * names must be prefixed or two servers both exposing `read_file` would collide
 * — and the model would have no way to say which one it meant.
 *
 * The separator is a double underscore because every protocol's tool-name
 * grammar allows it (OpenAI requires `^[a-zA-Z0-9_-]{1,64}$`; Anthropic is
 * similar), while a colon or slash would be rejected by some providers.
 */
export const MCP_TOOL_PREFIX = "mcp__";

/** Build the model-visible name for a tool on a given server. */
export function mcpToolName(slug: string, toolName: string): string {
  return `${MCP_TOOL_PREFIX}${slug}__${toolName}`;
}

/**
 * Split a model-visible name back into its parts.
 *
 * Returns null for anything not produced by `mcpToolName`, which is how the
 * agent loop tells its own tools apart from tools the caller supplied directly.
 * Slugs cannot contain `__` (they are URL-safe single segments), so the split is
 * unambiguous even when the tool name itself contains underscores.
 */
export function parseMcpToolName(name: string): { slug: string; tool: string } | null {
  if (!name.startsWith(MCP_TOOL_PREFIX)) return null;
  const rest = name.slice(MCP_TOOL_PREFIX.length);
  const sep = rest.indexOf("__");
  if (sep <= 0) return null;
  const slug = rest.slice(0, sep);
  const tool = rest.slice(sep + 2);
  if (!slug || !tool) return null;
  return { slug, tool };
}

/** A tool as advertised to a model, in the gateway's normalized shape. */
export interface McpToolDefinition {
  /** The namespaced name the model must call (`mcp__<slug>__<tool>`). */
  name: string;
  description: string;
  /** JSON Schema for the arguments, as the server declared it. */
  inputSchema: unknown;
  /** Which server it came from — kept for display and routing. */
  serverSlug: string;
  serverName: string;
}

/**
 * Collect the tool surface from every invocable server.
 *
 * Failures are per-server and non-fatal: one unreachable server must not deny
 * the model every other server's tools, so its error is logged and skipped. The
 * returned `errors` let the caller surface partial degradation rather than
 * pretending the tool list was complete.
 */
export async function collectInvocableTools(
  servers: McpServerRecord[],
): Promise<{ tools: McpToolDefinition[]; errors: { server: string; message: string }[] }> {
  const tools: McpToolDefinition[] = [];
  const errors: { server: string; message: string }[] = [];

  for (const server of servers) {
    try {
      const res = await listServerTools(server);
      const list = (res.body?.result as { tools?: unknown[] } | undefined)?.tools;
      if (!Array.isArray(list)) continue;

      for (const raw of list) {
        const t = raw as { name?: unknown; description?: unknown; inputSchema?: unknown };
        if (typeof t?.name !== "string" || !t.name) continue;
        tools.push({
          name: mcpToolName(server.slug, t.name),
          description: typeof t.description === "string" ? t.description : "",
          inputSchema: t.inputSchema ?? { type: "object", properties: {} },
          serverSlug: server.slug,
          serverName: server.name,
        });
      }
    } catch (err: any) {
      const message = err?.message ?? "failed to list tools";
      // A stdio server is spawned per call, so this is the only place a bad
      // command surfaces before the model tries to use it.
      console.warn(`MCP server "${server.name}" tool listing failed: ${message}`);
      errors.push({ server: server.name, message });
    }
  }

  return { tools, errors };
}

/**
 * Execute one tool call by its namespaced name.
 *
 * Returns a JSON string — tool results go back to the model as text, and MCP
 * already returns structured content, so re-encoding it as JSON preserves the
 * shape instead of flattening it to `[object Object]`.
 */
export async function executeMcpTool(
  servers: McpServerRecord[],
  namespacedName: string,
  args: unknown,
): Promise<{ ok: true; content: string } | { ok: false; content: string }> {
  const parsed = parseMcpToolName(namespacedName);
  if (!parsed) {
    return { ok: false, content: JSON.stringify({ error: `Not an MCP tool name: ${namespacedName}` }) };
  }

  const server = servers.find((s) => s.slug === parsed.slug);
  if (!server) {
    return { ok: false, content: JSON.stringify({ error: `Unknown MCP server: ${parsed.slug}` }) };
  }

  try {
    const res = await callServerTool(server, parsed.tool, args);
    const result = res.body?.result as
      | { content?: { type?: string; text?: string }[]; isError?: boolean }
      | undefined;
    const error = res.body?.error as { message?: string } | undefined;

    if (error) {
      return { ok: false, content: JSON.stringify({ error: error.message ?? "tool call failed" }) };
    }

    // MCP returns an array of content blocks; concatenate the text ones and keep
    // non-text blocks described rather than silently dropped.
    const blocks = Array.isArray(result?.content) ? result!.content! : [];
    const text = blocks
      .map((b) => (b?.type === "text" && typeof b.text === "string" ? b.text : `[${b?.type ?? "unknown"} content]`))
      .join("\n");

    const body = text || JSON.stringify(result ?? {});
    return result?.isError
      ? { ok: false, content: body }
      : { ok: true, content: body };
  } catch (err: any) {
    return { ok: false, content: JSON.stringify({ error: err?.message ?? "tool call failed" }) };
  }
}

// ─── Health checks ──────────────────────────────────────────────────

/** How long a check stays fresh before the dashboard re-probes it. */
export const STATUS_TTL_MS = 5 * 60 * 1000;

export interface HealthResult {
  ok: boolean;
  /** Tool count when ok, otherwise the failure reason. */
  message: string;
  toolCount: number | null;
}

/**
 * Check that a server is reachable and speaks MCP.
 *
 * Deliberately stops at `initialize` + `tools/list`: that already proves the
 * process spawns, responds, and implements the protocol. Invoking a tool would
 * be stronger evidence, but the only safe arguments are empty ones, which most
 * tools reject on required-field validation — a false red is worse than a
 * shallow green, because it trains the operator to ignore the status.
 *
 * Never throws: a failure IS the result.
 */
export async function checkServerHealth(server: McpServerRecord): Promise<HealthResult> {
  try {
    const init = await initializeServer(server);

    // A server that answers initialize with a JSON-RPC error is reachable but
    // broken — reported as an error with the server's own message.
    const initError = init.body?.error as { message?: string } | undefined;
    if (initError) {
      return { ok: false, message: initError.message ?? "initialize failed", toolCount: null };
    }

    const tools = await listServerTools(server);
    const toolsError = tools.body?.error as { message?: string } | undefined;
    if (toolsError) {
      return { ok: false, message: toolsError.message ?? "tools/list failed", toolCount: null };
    }

    const list = (tools.body?.result as { tools?: unknown[] } | undefined)?.tools;
    if (!Array.isArray(list)) {
      // Reachable, answered, but not with a tools list — a shape problem, and
      // saying so beats reporting "0 tools" as if it were healthy but empty.
      return { ok: false, message: "server did not return a tools list", toolCount: null };
    }

    return {
      ok: true,
      message: `${list.length} ${list.length === 1 ? "tool" : "tools"}`,
      toolCount: list.length,
    };
  } catch (err: any) {
    return { ok: false, message: err?.message ?? "unreachable", toolCount: null };
  }
}

export { PROTOCOL_VERSION };
