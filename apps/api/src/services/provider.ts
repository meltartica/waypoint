import {
  ProviderRouter,
  PROVIDER_SPECS,
  upstreamStatus,
  isAbortError,
  abortError,
} from "@waypoint/adapters";
import type { RouteObserver } from "@waypoint/adapters";
import type { ChatRequest, ChatResponse, StreamEvent, ToolCall, ToolDefinition, TokenUsage, FallbackChain } from "@waypoint/types";
import { prisma } from "./prisma.js";
import { classifyAccountFailure, partitionQuarantined, quarantineAccount } from "./account-health.js";
import { GatewayPolicyError, isGatewayPolicyError } from "./policy-error.js";
import { nativeProvidersForModel } from "./model-catalog.js";
import { providerOverridesFor, type ProviderOverride } from "./provider-config.js";
import { planRouting, type RoutingPlan } from "./routing.js";
import { aliasIndex, resolveAliasFrom, type ModelAlias } from "./model-aliases.js";
import { replayableBody } from "./request-replay.js";
import {
  bumpCounters,
  cacheKeyFor,
  lookupCache,
  recordMiss,
  recordStore,
  storeCache,
  type CachedAnswer,
  type CacheMatch,
} from "./prompt-cache.js";
import { logRequest, touchAccountUse, type RequestLogEntry } from "./request-log.js";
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
import { PYTHON_TOOL } from "./python-sandbox.js";

const tokenCounter = new TokenCounter();

/**
 * Who made the request.
 *
 * Carried as an object rather than the bare `userId` the provider used to take,
 * because the `requests` row is supposed to say WHICH CREDENTIAL made the call
 * (`gateway_key_id`/`gateway_key_prefix`) and those columns were never written:
 * `requireCaller` resolved the key and then every route dropped it, passing only
 * the user id down. Changing the parameter type means a route cannot silently
 * keep the old behaviour — the typecheck fails instead.
 *
 * `clientIp`/`userAgent` ride along for the same reason: the columns exist, the
 * request drawer lists them, and nothing filled them.
 */
export interface Caller {
  userId: string;
  gatewayKeyId?: string | null;
  gatewayKeyPrefix?: string | null;
  clientIp?: string | null;
  userAgent?: string | null;
  /**
   * Providers this key may route to. Null (the stored `"all"`) means every
   * connection. Enforced by `applyRoutingPolicy`.
   */
  allowedConnections?: string[] | null;
  /**
   * The caller's tenant (T3-4b). Null means instance-level: every account is reachable.
   *
   * A tenant restricts routing to that tenant's accounts PLUS the shared pool
   * (`tenantId === null`), which is what lets an operator keep one account for everyone
   * and give a team its own without inventing a second gateway.
   */
  tenantId?: string | null;
  /**
   * Prefer the provider a model id is native to when several can serve it.
   * Enforced by `applyRoutingPolicy` through `Account.priority`.
   */
  autoResolve?: boolean;
  /**
   * The key opted out of request logging.
   *
   * Honoured as **no `requests` row at all** — not a row with blanked fields,
   * which would still leave a timestamp, a token count and a cost behind, and so
   * would not be what the switch says. `lastUsedAt` is still refreshed: it is
   * account health, not usage history.
   */
  noLog?: boolean;
}

/**
 * The tenant filter for the account pool (T3-4b).
 *
 * A caller with no tenant is instance-level and gets an EMPTY filter, which is what keeps
 * today's single-user install behaving exactly as before. A caller with a tenant gets that
 * tenant's accounts plus the shared pool.
 *
 * Applied to every account query - buffered and streaming alike - because a scope that
 * covers only some of them is a scope that can be stepped around: a call that skipped it
 * would otherwise reach another tenant's account.
 */
export function tenantScope(caller: Caller): { OR?: { tenantId: string | null }[] } {
  if (!caller.tenantId) return {};
  return { OR: [{ tenantId: caller.tenantId }, { tenantId: null }] };
}

/** The attribution columns, spread into every log entry this service writes. */
function attribution(caller: Caller) {
  return {
    gatewayKeyId: caller.gatewayKeyId ?? null,
    gatewayKeyPrefix: caller.gatewayKeyPrefix ?? null,
    clientIp: caller.clientIp ?? null,
    userAgent: caller.userAgent ?? null,
  };
}

/**
 * Write a usage row, unless the key asked for none.
 *
 * One place, so "no log" cannot be honoured on the success path and forgotten on
 * the failure path — which is exactly the kind of leak the switch exists to
 * prevent (a failed request still reveals which model, when, and from where).
 */
function recordRequest(caller: Caller, entry: RequestLogEntry): void {
  if (caller.noLog) {
    touchAccountUse(entry.accountId);
    return;
  }
  logRequest(entry);
}

/**
 * What one pass through the router reports back to the agent loop.
 *
 * Named rather than inline so the loop can hold the result of a `yield*` in a
 * variable declared outside its `try` — needed to catch a cancellation without
 * also swallowing a real failure.
 */
interface StreamPass {
  text: string;
  usage?: TokenUsage;
  finishReason: ChatResponse["finishReason"];
  model: string;
  provider: string;
  id: string;
  ttftMs: number | null;
  toolCalls: ToolCall[];
  /** Accounts tried, summed across this pass. */
  attempts: number;
  /** Accounts skipped because they were already benched. */
  quarantinedSkips: number;
  /** True when this pass was served by the buffered fallback. */
  fallback: boolean;
}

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
 * Per-request routing bookkeeping, recorded on the `requests` row.
 *
 * `attempts > 1` means the gateway paid an upstream round trip it did not want,
 * and `quarantinedSkips > 0` means it avoided one. Both are in the request log
 * rather than only in container logs, because a dead account used to be visible
 * nowhere else: the row said `200 success` while a quarter-second of latency and
 * a wasted call sat behind it.
 */
interface RoutingStats {
  attempts: number;
  quarantinedSkips: number;
  /** The provider of the last account that failed, for an accurate failure row. */
  lastFailureProvider?: string;
}

/**
 * The pool this request may actually try: capable of serving the model, and not
 * currently benched.
 *
 * Order matters between the two narrowings. `capableAccounts` can return the FULL
 * pool (when no account claims the model), and the quarantine filter then applies
 * to all of it; doing it the other way round would let a benched account back in
 * through that fallback.
 */
function routableAccounts<T extends { id: string; models: unknown }>(
  accounts: T[],
  model: string,
  stats: RoutingStats,
): T[] {
  const { usable, skipped } = partitionQuarantined(capableAccounts(accounts, model));
  stats.quarantinedSkips += skipped.length;
  return usable;
}

/**
 * Records attempts, and benches accounts whose failure is deterministic.
 *
 * The discount is measured, not theoretical: `opencode_zen` was answering
 * "Insufficient account funds" on roughly every other request, and each one cost
 * an upstream round trip before a funded account was reached.
 */
function routingObserver(stats: RoutingStats): RouteObserver {
  return {
    onAttempt: () => {
      stats.attempts++;
    },
    onFailure: (account, err) => {
      stats.lastFailureProvider = account.provider;
      const reason = classifyAccountFailure(err);
      // Transient failures (429, 5xx, timeouts) deliberately do NOT bench the
      // account; see account-health.ts.
      if (reason) quarantineAccount(account.id, account.provider, reason);
    },
  };
}

/**
 * Prisma row -> the `Account` shape adapters expect.
 *
 * Shared by routing and by the credential probe so the two cannot diverge on
 * field names or date types.
 *
 * `overrides` is the REQUESTING caller's `ProviderConfig` for this provider. It
 * is applied here, at the last moment before an adapter sees the account, because
 * that is the only point that knows both the account (instance-wide) and the
 * caller (per user) - see `provider-config.ts` for why the two must not be
 * conflated. An override of `null` leaves the stored account untouched.
 */
function toAdapterAccount(a: AccountRow, overrides?: ProviderOverride | null) {
  return {
    ...a,
    provider: a.provider as any,
    lastUsedAt: a.lastUsedAt?.toISOString(),
    createdAt: a.createdAt.toISOString(),
    // The account's own endpoint is the fallback: an override replaces it, and
    // clearing the override restores it without touching the account row.
    endpoint: overrides?.endpoint ?? a.endpoint ?? null,
    customHeaders: overrides?.customHeaders ?? null,
  };
}

// Register every adapter declared by a provider spec.
//
// This used to be twelve hand-written lines, and it was the line nobody
// remembered when adding a provider: an adapter that exists but is never
// registered makes `ProviderRouter` skip that provider with `if (!adapter)
// continue`, so the only symptom is "All providers in fallback chain exhausted"
// from a provider that looks configured. Driven from `PROVIDER_SPECS`, an
// unregistered provider is impossible.
const router = new ProviderRouter();
for (const spec of PROVIDER_SPECS) {
  router.registerAdapter(spec.create());
}

/**
 * Apply the caller's routing policy to the capable account pool.
 *
 * Two policies live here rather than in `requireCaller`, because both depend on
 * something only the routing layer knows: which providers can actually serve the
 * requested model. The middleware authenticates; this decides who may serve.
 *
 *  - **`allowedConnections`** is a provider allowlist. It is applied as a FILTER,
 *    never as a reorder: `orderAccounts` rotates the array by a cursor under
 *    `round_robin`, so a preferred account put at the front lands at the back on
 *    most calls (the trap already documented for `capableAccounts`). A filter is
 *    rotation-invariant.
 *    A pool that becomes EMPTY is an error, not a fallback: silently widening to
 *    every provider would make the control decorative, which is the bug this
 *    whole class of work exists to remove.
 *  - **`autoResolve`** prefers the provider a model id is native to, expressed as
 *    `Account.priority` because the router groups by priority and rotates only
 *    WITHIN a group. That is the one ordering the rotation cannot defeat, and it
 *    keeps the other providers as a fallback instead of dropping them.
 *
 * Returns the pool plus whether the caller asked for a native preference, so the
 * caller can build a `priority` chain (the only strategy that honours it) without
 * changing the default strategy for everyone else.
 */
async function applyRoutingPolicy<T extends { provider: string; priority?: number }>(
  accounts: T[],
  caller: Caller,
  model: string,
): Promise<RoutingPlan<T>> {
  /*
   * The caller's `autoResolve` is resolved to a set of native providers and handed
   * to the planner, which decides how to express it. Doing the lookup here and the
   * ordering there keeps one place responsible for the order, so a new strategy
   * cannot forget the caller-level preference.
   */
  const native = caller.autoResolve ? await nativeProvidersForModel(model) : new Set<string>();
  return planRouting(filterAllowedConnections(accounts, caller.allowedConnections), { model, native });
}

/**
 * Apply the caller's connection allowlist to the capable pool.
 *
 * Extracted so it can be exercised directly: this is the part of the policy that
 * REFUSES rather than reorders, and it is the part a mistake would turn into either
 * a security hole (silently widening the pool) or an outage (refusing a valid
 * request), so it is worth a test that does not need a database.
 */
export function filterAllowedConnections<T extends { provider: string }>(
  accounts: T[],
  allowed: string[] | null | undefined,
): T[] {
  if (!allowed || allowed.length === 0) return accounts;
  const permitted = accounts.filter((a) => allowed.includes(a.provider));
  if (permitted.length === 0) {
    const requested = allowed.join(", ");
    throw new GatewayPolicyError(
      `This API key is restricted to ${requested}, and none of those providers can serve this model.`,
      "connection_not_allowed",
    );
  }
  return permitted;
}

/**
 * Turn what the client asked for into the model and provider that will serve it.
 *
 * Called at the top of every entry point (`chat`, `chatStream`), which is what gives
 * all five protocol surfaces the same behaviour without a line of per-route code. It
 * returns the request with the model REPLACED, so
 * everything downstream - capability narrowing, pricing, the native-provider lookup,
 * the `requests` row - sees the real model and attributes cost truthfully.
 *
 * The provider pin, when the alias has one, is applied as a filter on the account
 * pool immediately after the connection allowlist: an alias is an operator's
 * decision about where a name goes, and it must not be able to reach a provider the
 * caller's own key forbids, so the allowlist is still applied.
 */
async function resolveAlias<T extends ChatRequest>(request: T): Promise<{ request: T; alias: ModelAlias | null; pinnedProvider: string | null }> {
  const index = await aliasIndex();
  const found = resolveAliasFrom(index, request.model);
  if (!found) return { request, alias: null, pinnedProvider: null };
  return {
    request: { ...request, model: found.target },
    alias: found,
    pinnedProvider: found.provider ?? null,
  };
}

export class ProviderService {
  /**
   * Turn a cached answer into the stream a client asked for.
   *
   * The cached answer was produced by a buffered call, so replaying it means emitting
   * one text delta rather than the many the original stream would have had. That is what
   * a cache is: the same answer, delivered in one piece, and the routes render whatever
   * events they are given.
   */
  private async *replayCached(
    caller: Caller,
    cached: { answer: CachedAnswer; match: CacheMatch },
    started: number,
  ): AsyncGenerator<StreamEvent> {
    const { answer } = cached;
    const id = `${answer.id}-cached`;

    // Reasoning first: it is the scratchpad, and every surface maps it to its own
    // "thinking" channel. A cached answer that skipped it would look like a model that
    // stopped reasoning.
    if (answer.reasoning) yield { type: "reasoning", delta: answer.reasoning };
    if (answer.content) yield { type: "text", delta: answer.content };
    for (const [index, call] of (answer.toolCalls ?? []).entries()) {
      yield {
        type: "tool_call",
        index,
        id: call.id,
        name: call.name,
        argumentsDelta: call.arguments,
      };
    }
    yield {
      type: "done",
      finishReason: answer.finishReason,
      model: answer.model,
      id,
      usage: answer.usage,
    };

    /*
     * Zero tokens and zero cost, exactly as the buffered hit: nothing was sent upstream.
     * `ttftMs` is 0 rather than null, because a cached stream's "first token" is
     * immediate - and a null would make the dashboard read it as the buffered fallback.
     */
    recordRequest(caller, {
      userId: caller.userId,
      provider: answer.provider,
      model: answer.model,
      usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
      latencyMs: Date.now() - started,
      accountId: null,
      streamRequested: true,
      outcome: "cache_hit",
      upstreamAttempts: 0,
      quarantinedSkips: 0,
      ttftMs: 0,
      ...attribution(caller),
    });
  }

  /**
   * Route a chat request through the fallback chain.
   *
   * The caller's identity is used only to attribute the resulting `requests` row —
   * the provider accounts are **instance-wide**, shared by every user, so routing
   * never filters on the caller.
   *
   * **This buffered path does NOT run the MCP agent loop.** Executing a tool,
   * feeding the result back and asking again requires re-streaming, so the loop
   * lives in `chatStream`. A request carrying `mcp: true` here is served
   * normally with the caller's own tools — no MCP tool is advertised or executed.
   */
  async chat(caller: Caller, incoming: ChatRequest) {
    const { userId } = caller;
    // Aliases resolve here, so the pool narrowing, the pricing lookup and the log
    // row all see the real model id rather than a name the catalog has never heard of.
    const { request, pinnedProvider } = await resolveAlias(incoming);
    /*
     * Stamped before the cache lookup so a hit's latency is the whole round trip the
     * caller experienced - sub-millisecond, which is the number the feature is for.
     */
    const started = Date.now();

    /*
     * The prompt cache (T2-6), consulted before ANY provider work: the point of a cache
     * is not to make the call cheaper but to not make it. `cacheKeyFor` returns null for
     * anything non-deterministic, so this block costs one hash for a request that should
     * never be cached.
     */
    const cacheKey = cacheKeyFor(request);
    if (cacheKey) {
      const hit = await lookupCache(cacheKey);
      if (hit) {
        bumpCounters();
        const latencyMs = Date.now() - started;
        /*
         * Logged with zero tokens and zero cost, which is the truthful accounting: this
         * request consumed nothing upstream. Recording the cached response's tokens
         * would make the saved money invisible and the spend figures wrong in the
         * direction nobody notices.
         */
        recordRequest(caller, {
          userId,
          provider: hit.answer.provider,
          model: hit.answer.model,
          usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
          latencyMs,
          accountId: null,
          streamRequested: false,
          outcome: "cache_hit",
          upstreamAttempts: 0,
          quarantinedSkips: 0,
          ...attribution(caller),
        });
        logger.debug(`Cache ${hit.match} hit for ${request.model} (${cacheKey.slice(0, 8)})`);
        return {
          id: `${hit.answer.id}-cached`,
          provider: hit.answer.provider,
          model: hit.answer.model,
          content: hit.answer.content,
          finishReason: hit.answer.finishReason,
          usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
          latencyMs,
          ...(hit.answer.toolCalls?.length ? { toolCalls: hit.answer.toolCalls } : {}),
        } as ChatResponse;
      }
      recordMiss();
    }

    // Every active account this caller may reach — narrowed to those that list this
    // model, so a wrong-provider attempt is not paid for first.
    const all = await prisma.account.findMany({
      where: {
        active: true,
        // An alias may pin a provider, which is a filter on the pool like the
        // connection allowlist and never a way around it.
        ...(pinnedProvider ? { provider: pinnedProvider } : {}),
        ...tenantScope(caller),
      },
    });

    if (all.length === 0) {
      throw new Error("No active accounts configured");
    }

    const stats: RoutingStats = { attempts: 0, quarantinedSkips: 0 };
    const policy = await applyRoutingPolicy(routableAccounts(all, request.model, stats), caller, request.model);
    const accounts = policy.accounts;

    // Build fallback chain: the strategy and the retry budget come from the
    // instance's routing settings, and the order is decided by `planRouting`.
    const chain: FallbackChain = {
      strategy: policy.strategy,
      providers: accounts.map((a) => a.provider as any),
      maxRetries: policy.settings.maxRetries,
    };

    try {
      // Adapters key per-caller state (OpenCode's prompt-cache session) on this,
      // which used to come from the account's owner — no longer meaningful now
      // that accounts are shared.
      const scoped: ChatRequest = { ...request, callerUserId: userId };
      // This caller's endpoint/header overrides, resolved once for the attempt.
      const overrides = await providerOverridesFor(userId);
      // Route the request
      const { response, account } = await router.route(
        scoped,
        accounts.map((a) => toAdapterAccount(a, overrides.get(a.provider))),
        chain,
        routingObserver(stats),
      );

      /*
       * Costing and the `lastUsedAt` touch now happen in the log queue. They used
       * to be awaited here, which put one SELECT and two writes in front of every
       * buffered answer, after the answer already existed.
       */
      recordRequest(caller, {
        userId,
        provider: response.provider,
        model: response.model,
        usage: response.usage,
        latencyMs: response.latencyMs,
        accountId: account.id,
        streamRequested: false,
        outcome: "buffered",
        upstreamAttempts: stats.attempts,
        quarantinedSkips: stats.quarantinedSkips,
        // Stored so this call can be replayed later (T3-1). Built from `scoped` - the
        // request as the adapter saw it - so a replay is the same question with a
        // possibly different target, not a reconstruction of the wire body.
        replayBody: replayableBody(scoped),
        ...attribution(caller),
      });

      /*
       * Stored only after a COMPLETE answer, and never awaited: a cache write must not
       * add latency to the response it is caching, and a failed write must not fail the
       * request. The response is the deliverable; the cache is an optimisation.
       *
       * The cost is a race a client can lose: a repeat issued before this write commits
       * is a miss and pays full price. That is the right trade for a cache - the
       * alternative is putting a database write in front of every answer.
       */
      if (cacheKey) {
        recordStore();
        void storeCache(cacheKey, request, response).catch((err) => {
          // Logged rather than swallowed: a cache that never fills looks like a cache
          // that is working until someone reads the hit rate.
          logger.warn(`Prompt cache: could not store an entry - ${(err as Error)?.message ?? err}`);
        });
      }

      return response;
    } catch (err) {
      /*
       * A policy refusal never reached a provider: nothing was billed, and the
       * caller is still waiting, so it must not be recorded as a provider failure
       * (which would inflate the failure rate the routing and health decisions are
       * made from) and must not be answered as a 5xx. The route maps it to a 4xx
       * in the caller's own envelope.
       */
      if (isGatewayPolicyError(err)) throw err;

      /*
       * A cancellation is not a provider failure, and recording it as one made a
       * client that hit Stop look like a gateway error (and inflated the failure
       * count). It is its own outcome, exactly as on the streaming path.
       *
       * The upstream call itself is cancelled too: every adapter passes
       * `request.signal` to its SDK/fetch call, so this row is written as soon as
       * the client leaves rather than when the generation would have finished.
       */
      if (isAbortError(err, request.signal)) {
        recordRequest(caller, {
          userId,
          provider: stats.lastFailureProvider ?? accounts[0]?.provider ?? "unknown",
          model: request.model,
          usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
          latencyMs: Date.now() - started,
          status: "failed",
          statusCode: 499,
          error: "Client aborted the request.",
          streamRequested: false,
          outcome: "client_abort",
          upstreamAttempts: stats.attempts,
          quarantinedSkips: stats.quarantinedSkips,
          ...attribution(caller),
        });
        throw abortError(request.signal);
      }

      /*
       * Record the attempt before rethrowing. Without this a provider rejection
       * produced no row at all, so 400/429/5xx never showed up in the request log.
       *
       * Queued, so the caller's error is not delayed by a database write, and it
       * carries the routing stats: a request that exhausted four accounts is a
       * different problem from one that failed on the first.
       */
      const statusCode = upstreamStatus(err) ?? 502;
      const cause = (err as any)?.cause;
      recordRequest(caller, {
        userId,
        provider: stats.lastFailureProvider ?? accounts[0]?.provider ?? "unknown",
        model: request.model,
        usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
        latencyMs: Date.now() - started,
        status: statusCode === 429 ? "rate_limited" : "failed",
        statusCode,
        // The router wraps provider failures in a generic "exhausted" message and
        // keeps the real one on `.cause`; prefer it, so the log explains WHY.
        error: String(cause?.message ?? (err as any)?.message ?? err),
        streamRequested: false,
        outcome: "failed",
        upstreamAttempts: stats.attempts,
        quarantinedSkips: stats.quarantinedSkips,
        /*
         * A FAILED request is the one most worth replaying (T3-1): "the account was
         * disabled, try it again" and "that model is gone, try another" are the whole
         * point of a retry. Recording the body only on success left exactly the rows
         * someone wants to re-run as the ones with nothing stored.
         */
        replayBody: replayableBody(request),
        ...attribution(caller),
      });
      throw err;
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
  async *chatStream(caller: Caller, incoming: ChatRequest): AsyncGenerator<StreamEvent> {
    const { userId } = caller;
    const started = Date.now();

    /*
     * The prompt cache, before the MCP context is even loaded.
     *
     * A cached answer must skip `loadMcpContext` too: listing a tool server's tools is
     * real work (a process, or an HTTP round trip), and doing it to answer from a cache
     * would leave the expensive part in place. The alias is resolved here only so the
     * key matches the buffered path's - `streamOnce` resolves it again independently.
     */
    const { request } = await resolveAlias(incoming);
    const cacheKey = cacheKeyFor(request);
    if (cacheKey) {
      const hit = await lookupCache(cacheKey);
      if (hit) {
        bumpCounters();
        yield* this.replayCached(caller, hit, started);
        return;
      }
      recordMiss();
    }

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
     * Python is the second gateway built-in, independent of MCP exactly like
     * search: opt-in per request (`python: true`), no registered server, no
     * `mcp.invoke` permission. The containment is the sandbox container the
     * runner lives in, not a role check; if it is down the tool RESULT says
     * so and the turn still completes.
     */
    const wantsPython = request.python === true;

    /*
     * The gateway's own tool surface: MCP tools (when enabled) plus web search
     * and the python sandbox.
     *
     * Built as normalized `ToolDefinition`s rather than mixing shapes. MCP tools
     * arrive as `McpToolDefinition` and go through `mergeTools`, which converts
     * and namespaces them; web search and python are already plain definitions,
     * so they are merged in afterwards. Keeping the conversions separate is what
     * avoids one function needing to understand all of them.
     *
     * `hasGatewayTools` is what lets the loop continue for a SEARCH or PYTHON
     * call on a request that never asked for MCP — previously the loop stopped
     * whenever `mcpCtx` was null, so such a call would have been returned to the
     * caller as an unknown tool instead of being executed.
     */
    const merged = mcpCtx ? mergeTools(request.tools, mcpCtx.tools) : (request.tools ?? []);
    const takenNames = new Set(merged.map((t) => t.name));
    let withBuiltins =
      wantsSearch && !takenNames.has(WEB_SEARCH_TOOL.name)
        ? [...merged, WEB_SEARCH_TOOL as ToolDefinition]
        : merged;
    if (wantsPython && !takenNames.has(PYTHON_TOOL.name)) {
      withBuiltins = [...withBuiltins, PYTHON_TOOL as ToolDefinition];
    }
    const hasGatewayTools = (mcpCtx?.tools.length ?? 0) > 0 || wantsSearch || wantsPython;
    const effectiveTools = withBuiltins.length > 0 ? withBuiltins : undefined;

    let messages = request.messages;
    let round = 0;
    let totalUsage: TokenUsage | undefined;
    let lastModel = request.model;
    let lastProvider = "";
    let lastId = "";
    let ttftMs: number | null = null;
    /** Routing bookkeeping, summed across every round of the agent loop. */
    const stats: RoutingStats = { attempts: 0, quarantinedSkips: 0 };
    /** Whether any round was served by the buffered fallback. */
    let usedFallback = false;
    /** Whether the caller disconnected partway through. */
    let aborted = false;

    // Bounded agent loop. `round` counts assistant turns, so MAX_MCP_ROUNDS = 5
    // permits 5 tool-using turns before the loop is cut off.
    while (true) {
      /*
       * The caller can vanish between rounds — an agent that was told to stop, or
       * a closed connection — and there is nothing left to answer. Checked here as
       * well as inside the router so a cancelled request cannot start another
       * upstream round just to discover that.
       */
      if (request.signal?.aborted) {
        aborted = true;
        break;
      }

      let pass: StreamPass;
      try {
        pass = yield* this.streamOnce(caller, {
          ...request,
          messages,
          ...(effectiveTools?.length ? { tools: effectiveTools } : {}),
        });
      } catch (err) {
        /*
         * A cancellation ends the stream quietly. It is logged as its own outcome
         * rather than rethrown: the row is the only record that the caller hung
         * up, and throwing here would surface an error frame on a connection that
         * no longer has anyone reading it.
         */
        if (isAbortError(err, request.signal)) {
          aborted = true;
          break;
        }
        throw err;
      }

      lastModel = pass.model || lastModel;
      lastProvider = pass.provider || lastProvider;
      lastId = pass.id || lastId;
      stats.attempts += pass.attempts;
      stats.quarantinedSkips += pass.quarantinedSkips;
      if (pass.fallback) usedFallback = true;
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

    /*
     * `outcome` exists because `ttftMs == null` could not tell three different
     * situations apart, and planning was being done against a number that mixed
     * them: the caller asked for a buffered reply, the stream produced no TEXT at
     * all (a tool-call-only turn, which is the common case for a coding agent), or
     * a provider without `stream()` fell back to `chat()`.
     *
     * `client_abort` is the fourth: the caller stopped reading. Without it, a
     * cancelled stream was indistinguishable from a completed one in the request
     * log, so a coding agent that hit Stop looked like a request the gateway had
     * served in full.
     *
     * Queued rather than awaited: the route emits its terminal frame only once this
     * generator returns, so an awaited write here kept the client's stream open
     * until the database answered.
     */
    const outcome = aborted
      ? "client_abort"
      : usedFallback
        ? "fallback"
        : ttftMs !== null
          ? "streamed"
          : "streamed_no_text";

    recordRequest(caller, {
      userId,
      provider: lastProvider || "unknown",
      model: lastModel,
      usage: totalUsage ?? {
        inputTokens: 0,
        outputTokens: 0,
        totalTokens: 0,
      },
      latencyMs: Date.now() - started,
      ttftMs,
      streamRequested: true,
      outcome,
      upstreamAttempts: stats.attempts,
      quarantinedSkips: stats.quarantinedSkips,
      /*
       * Replayable, but only when nothing was consumed from the stream yet: a request
       * the caller aborted mid-way has a body that was never fully sent upstream, and
       * replaying it would present a partial attempt as the request that was made.
       */
      replayBody: aborted ? null : replayableBody(request),
      ...attribution(caller),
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
    caller: Caller,
    incoming: ChatRequest,
  ): AsyncGenerator<StreamEvent, StreamPass> {
    const { userId } = caller;
    const started = Date.now();
    // The same alias resolution as `chat()`, through the same helper: a streamed
    // request must resolve a name identically or the two paths disagree about which
    // provider pays.
    const { request, pinnedProvider } = await resolveAlias(incoming);
    // Instance-wide accounts — see `chat()`. Narrowed the same way, so the
    // streaming path does not pay for wrong-provider attempts before it starts.
    const all = await prisma.account.findMany({
      where: { active: true, ...(pinnedProvider ? { provider: pinnedProvider } : {}), ...tenantScope(caller) },
    });

    if (all.length === 0) {
      throw new Error("No active accounts configured");
    }

    const stats: RoutingStats = { attempts: 0, quarantinedSkips: 0 };
    const policy = await applyRoutingPolicy(routableAccounts(all, request.model, stats), caller, request.model);
    const accounts = policy.accounts;

    const chain: FallbackChain = {
      strategy: policy.strategy,
      providers: accounts.map((a) => a.provider as any),
      maxRetries: policy.settings.maxRetries,
    };
    // Same overlay as `chat()`, through the same helper, so the two paths cannot
    // disagree about which endpoint or headers an adapter receives.
    const overrides = await providerOverridesFor(userId);
    const routed = accounts.map((a) => toAdapterAccount(a, overrides.get(a.provider)));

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
    /**
     * Whether any event has already been yielded to the client.
     *
     * The buffered fallback in the catch below exists for providers that cannot
     * stream at all, and it must only run while the caller has received NOTHING.
     * Retrying a half-delivered stream through `chat()` regenerates the whole
     * answer and appends it, so the client renders a partial reply followed by a
     * complete copy of it.
     */
    let emitted = false;

    try {
      // Same per-caller scoping as `chat()`.
      for await (const chunk of router.stream(
        { ...request, callerUserId: userId },
        routed,
        chain,
        routingObserver(stats),
      )) {
        /*
         * Per chunk, not per account: this is what makes a disconnect stop the
         * upstream generation. Throwing here closes the router's generator (and
         * the adapter's, and the SDK's fetch, which aborts on `break`/`return`),
         * so the provider stops producing tokens nobody will read.
         */
        if (request.signal?.aborted) throw abortError(request.signal);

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
          // Set before yielding: once the consumer may have seen this event the
          // stream is no longer retryable, whether or not the yield itself throws.
          emitted = true;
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
        attempts: stats.attempts,
        quarantinedSkips: stats.quarantinedSkips,
        fallback: false,
      };
    } catch (err) {
      /*
       * A cancellation is checked BEFORE the buffered fallback. The fallback
       * re-runs the request from the top, so without this an aborted stream would
       * start a fresh full generation for a caller that has already gone away:
       * cancelling would cost more than waiting.
       */
      if (isAbortError(err, request.signal)) throw abortError(request.signal);
      /*
       * Once anything has been delivered, the buffered fallback is no longer a
       * recovery — it is a corruption. `chat()` would run the request again from
       * the top and yield the whole answer after the partial one, so the caller
       * sees `"The capital of France is" + "The capital of France is Paris."`.
       * Mid-stream failures therefore propagate: a truncated stream is the
       * caller's to handle, and the router already refuses to restart on another
       * account once it has emitted.
       */
      if (emitted) throw err;
      // Fall back to the non-streaming path rather than failing the client.
      console.warn("Streaming unavailable, falling back to buffered response:", err);
      const response = await this.chat(caller, { ...request, stream: false });
      yield { type: "text", delta: response.content };
      /*
       * `fallback: true` is what makes this visible in the request log. Without
       * it a fallback row is indistinguishable from a caller that simply asked
       * for a buffered reply, which is how half the traffic became unattributable.
       *
       * The counters are deliberately NOT carried over: `this.chat()` writes its
       * own row, so passing these on would double-count the same work.
       */
      return {
        text: response.content,
        usage: response.usage,
        finishReason: response.toolCalls?.length ? "tool_calls" : response.finishReason,
        model: response.model,
        provider: response.provider,
        id: response.id,
        ttftMs: null,
        toolCalls: response.toolCalls ?? [],
        attempts: 0,
        quarantinedSkips: 0,
        fallback: true,
      };
    }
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


