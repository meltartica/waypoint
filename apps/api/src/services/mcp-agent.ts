import type { ChatRequest, Message, ToolCall, ToolDefinition } from "@waypoint/types";
import { prisma } from "./prisma.js";
import { WEB_SEARCH_TOOL, resultsToToolText, webSearch } from "./web-search.js";
import { PYTHON_TOOL, pythonResultToToolText, runPython } from "./python-sandbox.js";
import { logger } from "@waypoint/utils";
import {
  collectInvocableTools,
  executeMcpTool,
  parseMcpToolName,
  type McpServerRecord,
  type McpToolDefinition,
} from "./mcp.js";

/**
 * The MCP agent loop: let a model call registered MCP tools, feed the results
 * back, and continue — repeatedly, up to a bound.
 *
 * ## Why this is opt-in at three levels
 *
 * Without this module a model can only *return* a tool call; the caller's client
 * runs it. Executing here means **a model's decision spawns a local process with
 * this API's privileges** (see `services/mcp.ts`). Every gate exists for that
 * reason and none of them are redundant:
 *
 *  1. `mcp.invoke` — the caller's role must hold it, checked at the route.
 *  2. `McpServer.invocable` — the operator marked that specific server.
 *  3. The request must ask for it (`mcp: true` / `mcp_servers: [...]`). Nobody
 *     gets tools injected ambiently.
 *
 * ## Bounds
 *
 * A model that keeps calling tools would otherwise loop forever and spend real
 * money. `MAX_ROUNDS` is the hard cap; reaching it is reported to the caller
 * rather than silently truncating the answer.
 */

/** Hard cap on assistant→tool→assistant rounds for one request. */
export const MAX_MCP_ROUNDS = 5;

export interface McpContext {
  /** Servers the model may call, already filtered to `invocable && enabled`. */
  servers: McpServerRecord[];
  tools: McpToolDefinition[];
  /** Per-server listing failures, surfaced so partial degradation is visible. */
  errors: { server: string; message: string }[];
}

/**
 * Load the model-visible MCP tool surface for a request.
 *
 * Returns null when the request did not ask for MCP at all, so the caller can
 * short-circuit without touching the database. `requestedSlugs` narrows the set
 * when a caller named servers explicitly; unknown or non-invocable slugs are
 * dropped rather than erroring, because a stale slug in a client config should
 * not fail the whole request.
 */
export async function loadMcpContext(
  enabled: boolean,
  requestedSlugs?: string[],
): Promise<McpContext | null> {
  if (!enabled) return null;

  const rows = await prisma.mcpServer.findMany({
    where: {
      enabled: true,
      // The security boundary: only servers an operator explicitly opted in.
      invocable: true,
      ...(requestedSlugs?.length ? { slug: { in: requestedSlugs } } : {}),
    },
  });

  if (rows.length === 0) return { servers: [], tools: [], errors: [] };

  const servers: McpServerRecord[] = rows.map((row) => ({
    id: row.id,
    name: row.name,
    slug: row.slug,
    transport: row.transport,
    command: row.command,
    args: row.args,
    env: row.env,
    url: row.url,
    enabled: row.enabled,
    invocable: row.invocable,
  }));

  const { tools, errors } = await collectInvocableTools(servers);
  return { servers, tools, errors };
}

/**
 * Merge MCP tools with tools the caller supplied.
 *
 * Caller-supplied tools win on a name collision: they came from the client that
 * is watching, and it — not this gateway — will execute them. An MCP tool must
 * never silently shadow one the client expects to handle itself.
 */
export function mergeTools(
  callerTools: ToolDefinition[] | undefined,
  mcpTools: McpToolDefinition[],
): ToolDefinition[] {
  const taken = new Set((callerTools ?? []).map((t) => t.name));
  const converted: ToolDefinition[] = mcpTools
    .filter((t) => !taken.has(t.name))
    .map((t) => ({
      name: t.name,
      description: t.description || `${t.serverName} tool`,
      // MCP declares a JSON Schema; the normalized ToolDefinition carries one
      // through unchanged, so no translation is needed for OpenAI-style calls.
      parameters: (t.inputSchema ?? { type: "object", properties: {} }) as Record<string, unknown>,
    }));
  return [...(callerTools ?? []), ...converted];
}

/** One completed tool exchange, retained for the transcript and for debugging. */
export interface McpToolExchange {
  call: ToolCall;
  ok: boolean;
  /** Result text, or the error message when `ok` is false. */
  content: string;
  durationMs: number;
}

/**
 * Split a turn's tool calls into the ones THIS GATEWAY must run and the ones the
 * CLIENT must run.
 *
 * This split is essential, not a nicety. A caller may supply its own tools — a
 * coding agent's local MCP servers, for instance — alongside opting into the
 * gateway's. Only names this gateway issued (`mcp__<slug>__<tool>`) belong to the
 * agent loop. Anything else is the client's responsibility, and running it here
 * would:
 *
 *   - fail, because no such tool exists in the gateway's registry, and
 *   - swallow the call, so the client never executes the tool it was asked for
 *     and the model gets an error string instead of a result.
 *
 * That second effect is the dangerous one: the model still produces a confident
 * answer, so a silently-skipped local tool looks like a successful turn.
 */
export function partitionToolCalls(calls: ToolCall[]): {
  /** Tools the gateway executes: namespaced MCP servers, plus its own built-ins. */
  gateway: ToolCall[];
  /** Everything else — forwarded to the client, never executed here. */
  client: ToolCall[];
} {
  const gateway: ToolCall[] = [];
  const client: ToolCall[] = [];
  for (const call of calls) {
    /*
     * Gateway-owned means an MCP tool OR one of the gateway's own built-ins.
     *
     * Checking only the `mcp__` prefix classified `web_search` as a CLIENT call,
     * so the gateway never ran it and the caller could not either — the model
     * asked to search, the request ended with `finish_reason: tool_calls` and no
     * result, and the user got an empty turn. Verified by tracing the stream:
     * one tool_call, zero tool_results, one done.
     */
    if (parseMcpToolName(call.name) || call.name === WEB_SEARCH_TOOL.name || call.name === PYTHON_TOOL.name)
      gateway.push(call);
    else client.push(call);
  }
  return { gateway, client };
}

/**
 * Execute every tool call in one assistant turn.
 *
 * Calls within a turn run **in parallel**: a model asking for three reads should
 * not wait three times the stdio timeout. Each is independently bounded by the
 * per-server ceiling in `services/mcp.ts`, so one hung server cannot stall the
 * others indefinitely.
 *
 * Results are returned in the model's original order regardless of completion
 * order — tool results are matched positionally in the next turn, so reordering
 * would attach the wrong output to the wrong call.
 */
export async function runToolCalls(
  /*
   * Nullable: `web_search` is a gateway tool that works with no MCP server
   * registered at all, so a request can legitimately arrive here with no MCP
   * context. Null means "no MCP servers", not "no tools".
   */
  ctx: McpContext | null,
  calls: ToolCall[],
): Promise<McpToolExchange[]> {
  const results = await Promise.all(
    calls.map(async (call): Promise<McpToolExchange> => {
      const started = Date.now();
      let args: unknown = {};
      try {
        args = call.arguments ? JSON.parse(call.arguments) : {};
      } catch {
        // A model can emit malformed JSON. Reporting it back lets it correct
        // itself on the next turn, which is far more useful than failing the
        // whole request.
        return {
          call,
          ok: false,
          content: JSON.stringify({ error: `Invalid JSON in tool arguments: ${call.arguments}` }),
          durationMs: Date.now() - started,
        };
      }

      /*
       * A gateway tool that is not an MCP server tool.
       *
       * Dispatched before `executeMcpTool`, which would otherwise reject it with
       * "Not an MCP tool name" — the same trap that once swallowed a client's own
       * tool. Search is gateway-owned, so it is handled here rather than being
       * given a fake MCP server registration.
       */
      if (call.name === WEB_SEARCH_TOOL.name) {
        const query = String((args as any)?.query ?? "").trim();
        const response = await webSearch(query);
        return {
          call,
          // An empty result set is a FAILED call for logging, but the model still
          // needs the text: it must be told there were no results so it can say
          // so instead of inventing an answer.
          ok: response.results.length > 0,
          content: resultsToToolText(response),
          durationMs: Date.now() - started,
        };
      }

      /*
       * The other gateway built-in: model-authored Python, run in the sandbox
       * container. Like search, dispatched before `executeMcpTool` (which
       * would reject the name) and like search it needs no MCP permission —
       * the containment is the sandbox container itself, not a role check,
       * and a run that fails there is reported to the model as a result
       * rather than failing the request.
       */
      if (call.name === PYTHON_TOOL.name) {
        const code = String((args as any)?.code ?? "");
        const result = await runPython(code, (args as any)?.timeoutMs);
        return {
          call,
          ok: result.ok,
          content: pythonResultToToolText(result),
          durationMs: Date.now() - started,
        };
      }

      const res = await executeMcpTool(ctx?.servers ?? [], call.name, args);
      return { call, ok: res.ok, content: res.content, durationMs: Date.now() - started };
    }),
  );

  logger.info(
    `MCP: executed ${results.length} tool call(s) — ${results.map((r) => `${r.call.name}=${r.ok ? "ok" : "err"}`).join(", ")}`,
  );

  return results;
}

/**
 * Append an assistant tool-call turn and the tool results to the conversation.
 *
 * The assistant message carries `toolCalls` and no content because that is what
 * every provider's wire format expects: the tool results must reference the call
 * ids from the turn that requested them, so the ordering and ids here are
 * load-bearing, not cosmetic.
 */
export function appendToolExchange(
  messages: Message[],
  calls: ToolCall[],
  results: McpToolExchange[],
): Message[] {
  return [
    ...messages,
    {
      role: "assistant",
      content: "",
      toolCalls: calls,
    } as Message,
    ...results.map(
      (r): Message => ({
        role: "tool",
        content: r.content,
        toolCallId: r.call.id,
        // Some providers render the tool name alongside the result; harmless
        // where unused.
        name: r.call.name,
      } as Message),
    ),
  ];
}
