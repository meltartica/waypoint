/**
 * The dashboard's shape of one registered MCP server, plus the three derivations
 * that must not be written twice.
 *
 * `endpointUrl` is here because the API reports a PATH (`/mcp/<slug>`) while what
 * a client pastes is a URL: the Vite dev proxy covers `/api` and `/v1` but not
 * `/mcp`, so the absolute form has to be built against `VITE_API_URL` rather than
 * `window.location`.
 */

/** What the API is willing to say about a stored credential. Never the secret. */
export interface AuthInfo {
  mode: "bearer" | "basic" | "prefix" | "raw" | "headers" | "oauth";
  /** Username for basic, the scheme for prefix. */
  hint: string | null;
  /** Header NAMES only, for the `headers` mode. */
  headerNames: string[];
}

/** One row of `GET /mcp`, as the dashboard renders it. */
export interface McpServer {
  id: string;
  name: string;
  slug: string;
  /** The wire protocol. The UI says Local/Remote, see `transportLabel`. */
  transport: "stdio" | "http";
  command: string | null;
  args: string[] | null;
  env: Record<string, string> | null;
  url: string | null;
  /** Mode and non-secret hint only: the token or password stays on the server. */
  authInfo: AuthInfo | null;
  /** External MCP clients may reach `/mcp/<slug>`. */
  enabled: boolean;
  /** A MODEL may run this server during a chat. A separate decision, on purpose. */
  invocable: boolean;
  /** `"ok"` | `"error"`. NULL means never checked, which is not the same as failing. */
  status: string | null;
  /** The tool count when ok, the failure reason when not. */
  statusMessage: string | null;
  toolCount: number | null;
  lastCheckedAt: string | null;
  /** True while a background check is in flight and this result is stale. */
  stale?: boolean;
  /** `/mcp/<slug>`, as the API reports it. */
  endpoint: string;
}

const API_ORIGIN =
  import.meta.env.VITE_API_URL ?? (typeof window === "undefined" ? "" : window.location.origin);

/** One query key, so a row's own mutation invalidates the same list the page reads. */
export const MCP_SERVERS_KEY = ["mcp-servers"] as const;

export function endpointUrl(server: Pick<McpServer, "endpoint">): string {
  const base = API_ORIGIN.startsWith("http") ? API_ORIGIN : window.location.origin;
  return `${base.replace(/\/$/, "")}${server.endpoint}`;
}

/**
 * Local / Remote, never stdio / http.
 *
 * Those are the WIRE PROTOCOLS. The operator is choosing where the server is, and
 * asking them to know MCP transport names in order to read a list is asking the
 * wrong question. The stored values stay as they are: display only.
 */
export function transportLabel(transport: McpServer["transport"]): string {
  return transport === "stdio" ? "Local" : "Remote";
}

/** Coarse "3m ago", for the status tooltip only. */
export function formatAgo(ms: number): string {
  const s = Math.floor(ms / 1000);
  if (s < 60) return `${s}s ago`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ago`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h}h ago`;
  return `${Math.floor(h / 24)}d ago`;
}

/** One tool as `GET /mcp/:id/tools` reports it. */
export interface McpTool {
  name: string;
  description: string;
  /** JSON Schema for the arguments, as the server declared it. */
  inputSchema: unknown;
}

/** One row of a tool's parameter list, for display. */
export interface ToolParam {
  name: string;
  /** A JSON Schema type, `string[]`, or a quoted enum union. */
  type: string;
  required: boolean;
}

export const MCP_TOOLS_KEY = ["mcp-tools"] as const;

function objectOrNull(value: unknown): Record<string, any> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, any>)
    : null;
}

/**
 * A JSON Schema node as a short type label.
 *
 * Depth-limited: a schema is untrusted input from a remote server, and a deeply
 * nested `items` chain would otherwise recurse until the sheet stops rendering.
 * Two levels is enough for `string[]` and `object[]`, which is what parameter lists
 * actually contain.
 */
function schemaType(definition: unknown, depth = 0): string {
  const doc = objectOrNull(definition);
  if (!doc || depth > 2) return "any";
  if (Array.isArray(doc.enum)) return doc.enum.map((v) => JSON.stringify(v)).join(" | ");

  const declared =
    typeof doc.type === "string"
      ? doc.type
      : Array.isArray(doc.type)
        ? doc.type.filter((t): t is string => typeof t === "string").join(" | ")
        : null;

  if (declared === "array") return `${schemaType(doc.items, depth + 1)}[]`;
  if (declared) return declared;
  // Composition without a `type` is common for unions; naming it is more honest
  // than "any", which reads like the schema said nothing.
  if (doc.oneOf || doc.anyOf) return "one of";
  return "any";
}

/**
 * The parameters a tool accepts, for the chips under its name.
 *
 * Reads `properties` and `required` only. A schema with neither is a tool that
 * takes no arguments, which renders as an empty list rather than as a failure.
 */
export function toolParams(schema: unknown): ToolParam[] {
  const root = objectOrNull(schema);
  const properties = objectOrNull(root?.properties);
  if (!properties) return [];
  const required = Array.isArray(root?.required)
    ? root!.required.filter((name: unknown): name is string => typeof name === "string")
    : [];

  return Object.entries(properties).map(([name, definition]) => ({
    name,
    type: schemaType(definition),
    required: required.includes(name),
  }));
}
