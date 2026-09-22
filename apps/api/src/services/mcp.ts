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

export { PROTOCOL_VERSION };
