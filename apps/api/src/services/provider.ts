import {
  ProviderRouter,
  OpenAIAdapter,
  AnthropicAdapter,
  GeminiAdapter,
  GroqAdapter,
  DeepSeekAdapter,
  MistralAdapter,
  XiaomiMiMoAdapter,
  OpenCodeZenAdapter,
  OpenCodeGoAdapter,
  DeepSeekWebAdapter,
  GitHubCopilotAdapter,
  OpenAICodexAdapter,
  upstreamStatus,
} from "@waypoint/adapters";
import type { ChatRequest, ChatResponse, StreamEvent, ToolCall, ToolDefinition, TokenUsage, FallbackChain } from "@waypoint/types";
import { prisma } from "./prisma.js";
import { computeCost, priceFor } from "./pricing.js";
import { TokenCounter } from "@waypoint/adapters";
import { logger } from "@waypoint/utils";
import {
  MAX_MCP_ROUNDS,
  appendToolExchange,
  loadMcpContext,
  mergeTools,
  partitionToolCalls,
  runToolCalls,
} from "./mcp-agent.js";
import { WEB_SEARCH_TOOL } from "./web-search.js";

const tokenCounter = new TokenCounter();

/**
 * Narrow the routing pool to accounts that actually list the requested model.
 *
 * The router walks accounts **in order** and only moves on when one FAILS, so a
 * model that most accounts do not serve paid the full cost of every wrong
 * attempt first. Measured on a real request: codex 400, opencode_zen 403,
 * mistral 400, groq 404 — and with `maxRetries: 2` plus 500ms→1000ms backoff
 * each, that was **~10 seconds before the working provider was even contacted**.
 * The stream itself was fine; the entire wait happened before it started, which
 * is why reasoning appeared to arrive only once the reply had finished. Cutting
 * it took first-token latency from 11.2s to 2.3s.
 *
 * **Filtered, and deliberately so.** Hoisting the capable account to the front
 * does NOT work here: `orderAccounts` under `round_robin` rotates the array by a
 * cursor (`[...active.slice(idx), ...active.slice(0, idx)]`), so a hoisted
 * account lands at the BACK on most calls and the penalty returns. A filtered
 * pool is rotation-invariant — rotating a one-element array is a no-op.
 *
 * The accounts dropped here provably cannot serve the model: they answered
 * 400/403/404, not a transient error, so retrying them buys only the wait. The
 * cost of the trade is that a STALE synced list could hide an account that would
 * have worked; that surfaces as a clear provider error rather than a wrong
 * answer, and the sync keeps those lists current.
 *
 * When nothing claims the model the full pool is used, so an unsynced or
 * freshly-added model routes exactly as it did before.
 */
function capableAccounts<T extends { models: unknown }>(accounts: T[], model: string): T[] {
  const capable = accounts.filter((a) =>
    Array.isArray(a.models) ? (a.models as string[]).includes(model) : false,
  );
  if (capable.length === 0 || capable.length === accounts.length) return accounts;

  logger.debug(
    `Routing ${model}: ${capable.length}/${accounts.length} account(s) list it; skipping the rest.`,
  );
  return capable;
}

/** Prisma account row, as returned by `prisma.account.find*`. */
type AccountRow = Awaited<ReturnType<typeof prisma.account.findFirstOrThrow>>;

/**
 * Prisma row -> the `Account` shape adapters expect.
 *
 * Shared by routing and by the credential probe so the two cannot diverge on
 * field names or date types.
 */
function toAdapterAccount(a: AccountRow) {
  return {
    ...a,
    provider: a.provider as any,
    lastUsedAt: a.lastUsedAt?.toISOString(),
    createdAt: a.createdAt.toISOString(),
  };
}

// Register all adapters
const router = new ProviderRouter();
router.registerAdapter(new OpenAIAdapter());
router.registerAdapter(new AnthropicAdapter());
router.registerAdapter(new GeminiAdapter());
router.registerAdapter(new GroqAdapter());
router.registerAdapter(new DeepSeekAdapter());
router.registerAdapter(new MistralAdapter());
router.registerAdapter(new XiaomiMiMoAdapter());
router.registerAdapter(new OpenCodeZenAdapter());
router.registerAdapter(new OpenCodeGoAdapter());
router.registerAdapter(new DeepSeekWebAdapter());
router.registerAdapter(new GitHubCopilotAdapter());
router.registerAdapter(new OpenAICodexAdapter());

export class ProviderService {
  /**
   * Route a chat request through the fallback chain.
   *
   * `userId` is used only to attribute the resulting `requests` row — the
   * provider accounts are **instance-wide**, shared by every user, so routing
   * never filters on the caller.
   *
   * **This buffered path does NOT run the MCP agent loop.** Executing a tool,
   * feeding the result back and asking again requires re-streaming, so the loop
   * lives in `chatStream`. A request carrying `mcp: true` here is served
   * normally with the caller's own tools — no MCP tool is advertised or executed.
   */
  async chat(userId: string, request: ChatRequest) {
    // Every active account on the instance, not this user's — narrowed to those
    // that list this model, so a wrong-provider attempt is not paid for first.
    const all = await prisma.account.findMany({
      where: { active: true },
    });

    if (all.length === 0) {
      throw new Error("No active accounts configured");
    }

    const accounts = capableAccounts(all, request.model);

    const started = Date.now();

    // Build fallback chain — round_robin rotates same-priority accounts
    const chain: FallbackChain = {
      strategy: "round_robin",
      providers: accounts.map((a) => a.provider as any),
      maxRetries: 2,
    };

    try {
      // Adapters key per-caller state (OpenCode's prompt-cache session) on this,
      // which used to come from the account's owner — no longer meaningful now
      // that accounts are shared.
      const scoped: ChatRequest = { ...request, callerUserId: userId };
      // Route the request
      const { response, account } = await router.route(
        scoped,
        accounts.map(toAdapterAccount),
        chain,
      );

      // Price from the synced models.dev catalog. A model with no catalog price is
      // recorded at cost 0 and flagged unpriced — never estimated.
      const price = await priceFor(response.provider, response.model);
      const { cost, unpriced } = computeCost(price, response.provider, response.usage);

      // Log the request
      await prisma.request.create({
        data: {
          userId,
          provider: response.provider,
          model: response.model,
          inputTokens: response.usage.inputTokens,
          outputTokens: response.usage.outputTokens,
          // Without these the cache-aware cost maths above would always see zero.
          cacheReadTokens: response.usage.cacheReadTokens ?? 0,
          cacheWriteTokens: response.usage.cacheWriteTokens ?? 0,
          cost,
          unpriced,
          latencyMs: response.latencyMs,
          status: "success",
          statusCode: 200,
        },
      });

      // Update the used account's lastUsedAt
      await prisma.account.update({
        where: { id: account.id },
        data: { lastUsedAt: new Date() },
      });

      return response;
    } catch (err) {
      // Record the attempt before rethrowing. Without this a provider rejection
      // produced no row at all, so 400/429/5xx never showed up in the request log.
      await this.logFailure(userId, request, accounts, err, Date.now() - started);
      throw err;
    }
  }

  /**
   * Persist a failed attempt with the upstream HTTP status.
   *
   * Never throws: the original provider error must reach the caller, so a logging
   * problem here is reported to the console instead of masking it.
   */
  private async logFailure(
    userId: string,
    request: ChatRequest,
    accounts: { provider: string }[],
    err: unknown,
    latencyMs: number,
  ): Promise<void> {
    const statusCode = upstreamStatus(err) ?? 502;
    // The router wraps provider failures with a generic "exhausted" message and
    // keeps the real one on `.cause` — prefer it, so the log explains WHY.
    const cause = (err as any)?.cause;
    const detail = String(cause?.message ?? (err as any)?.message ?? err);
    try {
      await prisma.request.create({
        data: {
          userId,
          provider: accounts[0]?.provider ?? "unknown",
          model: request.model,
          // A failed attempt bills nothing, so tokens and cost stay at zero. The
          // row is kept for visibility, not for spend accounting.
          inputTokens: 0,
          outputTokens: 0,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          cost: 0,
          unpriced: false,
          latencyMs,
          statusCode,
          status: statusCode === 429 ? "rate_limited" : "failed",
          error: detail.slice(0, 500),
        },
      });
    } catch (logErr) {
      console.error("Failed to record failed request:", logErr);
    }
  }

  /**
   * Stream a chat request, yielding structured events.
   *
   * Two properties matter here and are easy to get wrong:
   *
   *  1. **The request is logged exactly like `chat()`.** Without that, every
   *     streamed agent call would be invisible to Cost/Usage/analytics.
   *  2. **A provider that cannot stream falls back to `chat()`** and emits its
   *     result as a single text event. A client asking for a stream must not get
   *     a hard failure merely because the routed provider lacks `stream()`.
   */
  async *chatStream(userId: string, request: ChatRequest): AsyncGenerator<StreamEvent> {
    const started = Date.now();

    /*
     * Load the model-visible MCP tool surface, but ONLY when this request asked
     * for it. `mcp: true` enables every invocable server; `mcpServers: [...]`
     * narrows to those slugs. The route has already checked `mcp.invoke`, and
     * `loadMcpContext` filters on `invocable`, so this cannot widen access.
     */
    const wantsMcp = request.mcp === true || (request.mcpServers?.length ?? 0) > 0;
    const mcpCtx = await loadMcpContext(wantsMcp, request.mcpServers);

    if (mcpCtx?.errors.length) {
      // Tell the operator which servers failed to list, so a missing tool is
      // explained rather than mysterious. Non-fatal: the rest still work.
      logger.warn(
        `MCP: ${mcpCtx.errors.length} server(s) unavailable — ${mcpCtx.errors.map((e) => `${e.server}: ${e.message}`).join("; ")}`,
      );
    }

    /*
     * Web search is a gateway tool independent of MCP.
     *
     * Kept separate from `mcpCtx` on purpose: search needs no registered server
     * and no `mcp.invoke` permission, so folding it into the MCP context would
     * make the toggle silently depend on an unrelated security gate.
     */
    const wantsSearch = request.webSearch === true;

    /*
     * The gateway's own tool surface: MCP tools (when enabled) plus web search.
     *
     * Built as normalized `ToolDefinition`s rather than mixing shapes. MCP tools
     * arrive as `McpToolDefinition` and go through `mergeTools`, which converts
     * and namespaces them; web search is already a plain definition, so it is
     * merged in afterwards. Keeping the two conversions separate is what avoids
     * one function needing to understand both.
     *
     * `hasGatewayTools` is what lets the loop continue for a SEARCH call on a
     * request that never asked for MCP — previously the loop stopped whenever
     * `mcpCtx` was null, so a search call would have been returned to the caller
     * as an unknown tool instead of being executed.
     */
    const merged = mcpCtx ? mergeTools(request.tools, mcpCtx.tools) : (request.tools ?? []);
    const takenNames = new Set(merged.map((t) => t.name));
    const withSearch =
      wantsSearch && !takenNames.has(WEB_SEARCH_TOOL.name)
        ? [...merged, WEB_SEARCH_TOOL as ToolDefinition]
        : merged;
    const hasGatewayTools = (mcpCtx?.tools.length ?? 0) > 0 || wantsSearch;
    const effectiveTools = withSearch.length > 0 ? withSearch : undefined;

    let messages = request.messages;
    let round = 0;
    let totalUsage: TokenUsage | undefined;
    let lastModel = request.model;
    let lastProvider = "";
    let lastId = "";
    let ttftMs: number | null = null;

    // Bounded agent loop. `round` counts assistant turns, so MAX_MCP_ROUNDS = 5
    // permits 5 tool-using turns before the loop is cut off.
    while (true) {
      const pass = yield* this.streamOnce(userId, {
        ...request,
        messages,
        ...(effectiveTools?.length ? { tools: effectiveTools } : {}),
      });

      lastModel = pass.model || lastModel;
      lastProvider = pass.provider || lastProvider;
      lastId = pass.id || lastId;
      if (pass.ttftMs !== null && ttftMs === null) ttftMs = pass.ttftMs;
      if (pass.usage) {
        // Sum across rounds: every tool round is a real billed call, so reporting
        // only the last one would understate both tokens and cost.
        totalUsage = totalUsage
          ? {
              inputTokens: totalUsage.inputTokens + pass.usage.inputTokens,
              outputTokens: totalUsage.outputTokens + pass.usage.outputTokens,
              totalTokens: totalUsage.totalTokens + pass.usage.totalTokens,
              cacheReadTokens: (totalUsage.cacheReadTokens ?? 0) + (pass.usage.cacheReadTokens ?? 0),
              cacheWriteTokens: (totalUsage.cacheWriteTokens ?? 0) + (pass.usage.cacheWriteTokens ?? 0),
            }
          : pass.usage;
      }

      /*
       * Split the turn's calls: ours to run, theirs to run.
       *
       * A caller can supply its own tools — a coding agent's LOCAL MCP servers,
       * for example — while also opting into the gateway's. Only names the
       * gateway issued belong to this loop. Executing a client's tool here would
       * fail (no such tool in our registry) AND swallow the call, so the client
       * would never run it while the model answered confidently from an error
       * string. Verified as a real failure before this split existed.
       */
      const { gateway: gatewayCalls, client: clientCalls } =
        pass.finishReason === "tool_calls"
          ? partitionToolCalls(pass.toolCalls)
          : { gateway: [], client: [] };

      /*
       * Stop when there is nothing for the GATEWAY to do.
       *
       * `clientCalls.length > 0` means the model wants a tool the caller owns:
       * that turn must be handed back untouched, with `finish_reason:
       * tool_calls`, so the caller executes it and sends the result as the next
       * message — exactly how it worked before MCP existed.
       */
      if (gatewayCalls.length === 0 || !hasGatewayTools || round >= MAX_MCP_ROUNDS) {
        if (gatewayCalls.length > 0 && round >= MAX_MCP_ROUNDS) {
          // Say so rather than silently truncating — an answer that stopped
          // because a limit was hit must not look like a completed one.
          logger.warn(`MCP: round limit (${MAX_MCP_ROUNDS}) reached; ending the tool loop.`);
        }
        /*
         * Client-owned calls are NOT re-emitted here.
         *
         * The adapter already streamed them during the pass that just ended, so
         * echoing them would duplicate every one — the same defect that left
         * gateway tool rows spinning. The caller has them; it just needs the
         * terminal `done` below.
         */
        yield {
          type: "done",
          finishReason: pass.finishReason,
          model: lastModel,
          id: lastId,
          usage: totalUsage,
        };
        break;
      }

      round++;

      const results = await runToolCalls(mcpCtx, gatewayCalls);

      /*
       * Report each RESULT, and only the result.
       *
       * The call itself was already streamed by the adapter as the model emitted
       * it, so a client already has a row for it. Re-emitting `tool_call` here
       * produced a SECOND row for the same call: the result frame completes the
       * first match by id, leaving the duplicate spinning forever. Measured with
       * a live run — 6 tool rows, 4 of them stuck pending.
       *
       * `tool_result` is the part the client cannot get any other way, and it
       * carries the call id so it lands on the existing row.
       */
      for (const r of results) {
        yield { type: "tool_result", id: r.call.id, name: r.call.name, ok: r.ok, content: r.content };
      }

      messages = appendToolExchange(messages, gatewayCalls, results);
    }

    await this.logRequest(userId, {
      provider: lastProvider || "unknown",
      model: lastModel,
      usage: totalUsage ?? {
        inputTokens: 0,
        outputTokens: 0,
        totalTokens: 0,
      },
      latencyMs: Date.now() - started,
      ttftMs,
    });
  }

  /**
   * One pass through the router: stream to completion and report what happened.
   *
   * Extracted from `chatStream` so the MCP agent loop can run it repeatedly
   * without duplicating the accumulation, tool-fragment assembly and usage
   * handling — those must behave identically on every round.
   *
   * Events are yielded as they arrive; the return value carries what the loop
   * needs to decide whether to continue.
   */
  private async *streamOnce(
    userId: string,
    request: ChatRequest,
  ): AsyncGenerator<StreamEvent, {
    text: string;
    usage?: TokenUsage;
    finishReason: ChatResponse["finishReason"];
    model: string;
    provider: string;
    id: string;
    ttftMs: number | null;
    toolCalls: ToolCall[];
  }> {
    const started = Date.now();
    // Instance-wide accounts — see `chat()`. Narrowed the same way, so the
    // streaming path does not pay for wrong-provider attempts before it starts.
    const all = await prisma.account.findMany({ where: { active: true } });

    if (all.length === 0) {
      throw new Error("No active accounts configured");
    }

    const accounts = capableAccounts(all, request.model);

    const chain: FallbackChain = {
      strategy: "round_robin",
      providers: accounts.map((a) => a.provider as any),
      maxRetries: 2,
    };
    const routed = accounts.map((a) => ({
      ...a,
      provider: a.provider as any,
      lastUsedAt: a.lastUsedAt?.toISOString(),
      createdAt: a.createdAt.toISOString(),
    }));

    let text = "";
    let usage: TokenUsage | undefined;
    let finishReason: ChatResponse["finishReason"] = "stop";
    let model = request.model;
    let responseId = "";
    let provider = "";
    /** Time to first visible token; null until content actually starts arriving. */
    let ttftMs: number | null = null;
    // Tool-call fragments accumulate by index; arguments arrive split.
    const toolAcc = new Map<number, { id: string; name: string; args: string }>();

    try {
      // Same per-caller scoping as `chat()`.
      for await (const chunk of router.stream({ ...request, callerUserId: userId }, routed, chain)) {
        if (chunk.id) responseId = chunk.id;
        for (const event of chunk.events) {
          switch (event.type) {
            case "text":
              // Measure on the first NON-EMPTY delta: providers often open with an
              // empty role frame, and a reasoning model may sit silent for tens of
              // seconds before real content, which is the wait a user perceives.
              if (ttftMs === null && event.delta.length > 0) ttftMs = Date.now() - started;
              text += event.delta;
              break;
            case "reasoning":
              /*
               * Reasoning is forwarded to the client but deliberately excluded
               * from `text`, which is what the token fallback counts and what the
               * caller sees as the answer. A model's scratchpad is not the reply.
               *
               * It also does NOT stamp `ttftMs`: that column measures the wait
               * before the user sees output, and reasoning tokens are precisely
               * the silent phase being measured. Counting them would report a
               * near-zero first-token time and make the metric meaningless.
               */
              break;
            case "tool_call": {
              const cur = toolAcc.get(event.index) ?? { id: "", name: "", args: "" };
              if (event.id) cur.id = event.id;
              if (event.name) cur.name = event.name;
              if (event.argumentsDelta) cur.args += event.argumentsDelta;
              toolAcc.set(event.index, cur);
              break;
            }
            case "usage":
              usage = event.usage;
              break;
            case "done":
              finishReason = event.finishReason;
              if (event.model) model = event.model;
              if (event.id) responseId = event.id;
              // Swallowed here: a single authoritative `done` is emitted after the
              // loop, once tool fragments and usage are resolved. Forwarding the
              // adapter's own `done` as well would emit two terminal events, which
              // is a protocol violation (duplicate message_stop / [DONE]).
              continue;
          }
          yield event;
        }
      }

      const toolCalls: ToolCall[] = [...toolAcc.entries()]
        .sort((a, b) => a[0] - b[0])
        .filter(([, v]) => v.name)
        .map(([, v]) => ({ id: v.id || `call_${v.name}`, name: v.name, arguments: v.args || "{}" }));

      if (toolCalls.length) finishReason = "tool_calls";

      // Providers often omit usage on streams; fall back to a local estimate so
      // the request is still accounted for rather than logged as zero.
      const finalUsage: TokenUsage = usage ?? {
        inputTokens: tokenCounter.countTokens(request.messages.map((m) => m.content).join(" ")),
        outputTokens: tokenCounter.countTokens(text),
        totalTokens:
          tokenCounter.countTokens(request.messages.map((m) => m.content).join(" ")) +
          tokenCounter.countTokens(text),
      };

      // The caller emits the single authoritative `done` — it knows whether the
      // agent loop will continue, which this pass does not.
      return {
        text,
        usage: finalUsage,
        finishReason,
        model,
        provider: provider || (accounts[0]?.provider ?? "unknown"),
        id: responseId,
        ttftMs,
        toolCalls,
      };
    } catch (err) {
      // Fall back to the non-streaming path rather than failing the client.
      console.warn("Streaming unavailable, falling back to buffered response:", err);
      const response = await this.chat(userId, { ...request, stream: false });
      yield { type: "text", delta: response.content };
      return {
        text: response.content,
        usage: response.usage,
        finishReason: response.toolCalls?.length ? "tool_calls" : response.finishReason,
        model: response.model,
        provider: response.provider,
        id: response.id,
        ttftMs: null,
        toolCalls: response.toolCalls ?? [],
      };
    }
  }

  /** Shared request logging so streaming and non-streaming stay consistent. */
  private async logRequest(
    userId: string,
    entry: {
      provider: string;
      model: string;
      usage: TokenUsage;
      latencyMs: number;
      /** Omitted for buffered (non-streamed) calls. */
      ttftMs?: number | null;
    },
  ) {
    const price = await priceFor(entry.provider, entry.model);
    const { cost, unpriced } = computeCost(price, entry.provider, entry.usage);

    await prisma.request.create({
      data: {
        userId,
        provider: entry.provider,
        model: entry.model,
        inputTokens: entry.usage.inputTokens,
        outputTokens: entry.usage.outputTokens,
        cacheReadTokens: entry.usage.cacheReadTokens ?? 0,
        cacheWriteTokens: entry.usage.cacheWriteTokens ?? 0,
        cost,
        unpriced,
        latencyMs: entry.latencyMs,
        ttftMs: entry.ttftMs ?? null,
        status: "success",
        statusCode: 200,
      },
    });
  }
  /**
   * Probe one specific account with a minimal request, through its real adapter.
   *
   * Deliberately **not** `chat()`: that picks whichever account the router
   * prefers (so "Test" on one account could exercise a different one) and writes
   * a `requests` row (so a diagnostic ping would land in usage analytics and
   * cost). This goes straight to the adapter for the account that was clicked
   * and records nothing.
   *
   * Going through the adapter is also what makes every provider testable. The
   * previous implementation was a hand-rolled per-provider fetch switch that
   * took `apiKey` and knew nine providers, so anything OAuth-based was simply
   * unsupported — and it duplicated auth logic (Copilot's token exchange,
   * Codex's identity headers and `client_version`) that the adapters already get
   * right. Requests needing a second credential or a minted token now work
   * because the adapter already knows how to obtain them.
   */
  async testAccount(account: AccountRow, model: string): Promise<{ latencyMs: number; model: string }> {
    const adapter = router.getAdapter(account.provider as any);
    if (!adapter) {
      throw new Error(`No adapter registered for provider "${account.provider}"`);
    }

    const started = Date.now();
    // One token of output: enough to prove auth and reachability, cheap enough
    // to run on demand.
    const response = await adapter.chat(
      { model, messages: [{ role: "user", content: "Hi" }], maxTokens: 1 },
      toAdapterAccount(account) as any,
    );

    return {
      latencyMs: response.latencyMs ?? Date.now() - started,
      model: response.model ?? model,
    };
  }

  /**
   * One-shot completion against a SPECIFIC account and model, recording nothing.
   *
   * Used for gateway overhead rather than user traffic — currently describing an
   * image for a model that cannot see it. Two properties matter and both are
   * deliberate:
   *
   *  - It does **not** route. The caller names the account, so a support call
   *    cannot be silently served by a different provider than intended.
   *  - It writes **no `requests` row**. Billing the user's quota for the
   *    gateway's own vision call would misreport their usage, and the dashboard
   *    would show traffic they never asked for.
   */
  async complete(
    account: AccountRow,
    model: string,
    request: Pick<ChatRequest, "messages"> & Partial<ChatRequest>,
  ): Promise<ChatResponse> {
    const adapter = router.getAdapter(account.provider as any);
    if (!adapter) {
      throw new Error(`No adapter registered for provider "${account.provider}"`);
    }
    return adapter.chat({ model, ...request } as ChatRequest, toAdapterAccount(account) as any);
  }
}

export const providerService = new ProviderService();
