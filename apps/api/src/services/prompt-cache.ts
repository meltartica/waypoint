/**
 * The prompt cache (T2-6): answer an identical request without paying for it twice.
 *
 * One layer: **exact** - the same request, byte for byte after normalisation, returns the
 * stored answer. That is the layer which can be trusted unconditionally, so it is the one
 * with no configuration beyond a TTL.
 *
 * A **semantic** layer (a *different* prompt close enough in embedding space) used to sit
 * behind it. It was removed with the embeddings feature: "close enough" is a judgement
 * about the caller's workload that the gateway cannot make for them, and a wrong semantic
 * hit is a confidently wrong answer rather than an error.
 *
 * ## What is cacheable, and why the rule is narrow
 *
 * Only a request that is **deterministic**: `temperature === 0` (explicitly, not by
 * omission - an unset temperature is a provider default, usually 1) and no `mcp: true`
 * (the agent loop can execute tools, whose effects are not a function of the prompt).
 * Everything else is a request whose answer is *supposed* to vary; serving it from a
 * cache would be a bug that looks like a feature working.
 *
 * `maxTokens`, `topP`, `stop`, `seed` and the tool definitions are all part of the key,
 * so changing any of them is a different request. That is the safe direction: a key
 * that is too specific costs a cache miss, and one that is too loose returns an answer
 * to a question that was not asked.
 *
 * ## Why the stored entry holds a whole response rather than a stream
 *
 * The entry is the normalised `ChatResponse`. A streaming caller can be served from it
 * (the route renders whatever events it is given) but a streaming turn only *fills* the
 * cache when the gateway assembled the answer itself - see `chatStream`'s accumulation.
 */

import { createHash } from "node:crypto";
import type { ChatRequest, ChatResponse, ToolCall, TokenUsage } from "@waypoint/types";
import { prisma } from "./prisma.js";
import { computeCost, priceFor } from "./pricing.js";

/** Master switch. Off means no lookup and no store. */
export const CACHE_ENABLED = (process.env.PROMPT_CACHE ?? "on").toLowerCase() !== "off";
/** How long an entry stays servable. */
export const CACHE_TTL_MS = Number(process.env.PROMPT_CACHE_TTL_MS ?? 3_600_000);
/** Bounded so an unbounded cache cannot become the largest table in the database. */
export const CACHE_MAX_ENTRIES = Number(process.env.PROMPT_CACHE_MAX_ENTRIES ?? 2_000);

/** The only kind of match left: the same request, byte for byte. */
export type CacheMatch = "exact";

export interface CachedAnswer {
  content: string;
  reasoning: string | null;
  toolCalls: ToolCall[] | null;
  finishReason: ChatResponse["finishReason"];
  usage: TokenUsage;
  provider: string;
  model: string;
  id: string;
}

/**
 * The cache key, or null when the request must not be cached.
 *
 * A hash of a **canonical JSON projection** rather than the raw body: field order,
 * whitespace and keys the request happens to carry (a `stream` flag, a `user` field, an
 * `mcp` extension) must not change which request it is, or the hit rate would depend on
 * the client's serialiser.
 */
export function cacheKeyFor(request: ChatRequest): string | null {
  if (!CACHE_ENABLED) return null;
  // Only an EXPLICIT zero. An absent temperature is the provider's default, which is
  // not 0 for any provider here, and treating "unset" as deterministic would cache
  // creative answers.
  if (request.temperature !== 0) return null;
  // The agent loop can run tools; their side effects are not a function of the prompt.
  if (request.mcp === true || (request.mcpServers?.length ?? 0) > 0) return null;
  if (request.webSearch === true) return null;

  const projection = {
    model: request.model,
    messages: request.messages.map((m) => ({
      role: m.role,
      // Content is normalised to its text form so an identical message sent as one
      // string and as a single text part hashes the same.
      content: typeof m.content === "string" ? m.content : JSON.stringify(m.content),
      name: m.name ?? null,
      toolCallId: m.toolCallId ?? null,
      toolCalls: m.toolCalls?.map((call) => ({ id: call.id, name: call.name, arguments: call.arguments })) ?? null,
    })),
    maxTokens: request.maxTokens ?? null,
    topP: request.topP ?? null,
    stop: request.stop ?? null,
    seed: request.seed ?? null,
    frequencyPenalty: request.frequencyPenalty ?? null,
    presencePenalty: request.presencePenalty ?? null,
    tools: request.tools?.map((t) => ({ name: t.name, description: t.description ?? null, parameters: t.parameters ?? null })) ?? null,
    toolChoice: request.toolChoice ?? null,
  };
  return createHash("sha256").update(JSON.stringify(projection)).digest("hex");
}

/**
 * The text kept for display as the entry's `promptPreview` in the dashboard: the
 * conversation minus the scaffolding the client sends alongside it.
 */
export function promptTextFor(request: ChatRequest): string {
  return request.messages
    .filter((m) => m.role === "user" || m.role === "system")
    .map((m) => (typeof m.content === "string" ? m.content : JSON.stringify(m.content)))
    .join("\n");
}

function toAnswer(entry: {
  content: string;
  reasoning: string | null;
  toolCalls: unknown;
  finishReason: string;
  usage: unknown;
  provider: string;
  model: string;
  id: string;
}): CachedAnswer {
  return {
    content: entry.content,
    reasoning: entry.reasoning,
    toolCalls: (entry.toolCalls as ToolCall[] | null) ?? null,
    finishReason: entry.finishReason as ChatResponse["finishReason"],
    usage: entry.usage as TokenUsage,
    provider: entry.provider,
    model: entry.model,
    id: entry.id,
  };
}

/**
 * Look for an answer to this request: one indexed read on the normalised key.
 */
export async function lookupCache(
  key: string,
): Promise<{ answer: CachedAnswer; match: CacheMatch; entryId: string } | null> {
  if (!CACHE_ENABLED) return null;

  const entry = await prisma.promptCacheEntry.findFirst({
    where: { key, expiresAt: { gt: new Date() } },
  });
  if (!entry) return null;

  // Counted on read rather than on response completion: the hit is what saved the
  // money, whether or not the caller read the whole answer.
  await prisma.promptCacheEntry.update({ where: { id: entry.id }, data: { hits: { increment: 1 }, lastHitAt: new Date() } });
  return { answer: toAnswer(entry), match: "exact", entryId: entry.id };
}

/**
 * Store an answer.
 *
 * `hits` starts at 0 for a *new* entry and the existing row is left alone when the key
 * is already present: a re-stored answer must not reset the count that measures the
 * entry's value. The stored cost is what ONE avoided call would have cost, so the
 * overview can multiply by hits rather than re-pricing every entry on every read.
 */
export async function storeCache(
  key: string,
  request: ChatRequest,
  response: ChatResponse,
): Promise<void> {
  if (!CACHE_ENABLED) return;
  // An empty answer is not worth serving: a cached "" would be indistinguishable from a
  // failure and could be replayed long after the cause was fixed.
  if (response.content === "" && !response.toolCalls?.length) return;

  const price = await priceFor(response.provider, response.model);
  const { cost } = computeCost(price, response.provider, response.usage);
  const promptText = promptTextFor(request);

  const existing = await prisma.promptCacheEntry.findUnique({ where: { key }, select: { id: true } });
  if (existing) {
    await prisma.promptCacheEntry.update({
      where: { id: existing.id },
      data: {
        content: response.content,
        expiresAt: new Date(Date.now() + CACHE_TTL_MS),
      },
    });
    return;
  }

  await enforceLimit();
  await prisma.promptCacheEntry.create({
    data: {
      key,
      model: request.model,
      provider: response.provider,
      content: response.content,
      reasoning: null,
      toolCalls: (response.toolCalls as never) ?? undefined,
      finishReason: response.finishReason,
      usage: response.usage as never,
      promptText: promptText.slice(0, 500),
      savedUsd: cost,
      expiresAt: new Date(Date.now() + CACHE_TTL_MS),
    },
  });
}

/** Evict least-recently-used entries when the cap is reached. */
async function enforceLimit(): Promise<void> {
  const count = await prisma.promptCacheEntry.count();
  if (count < CACHE_MAX_ENTRIES) return;
  const excess = count - CACHE_MAX_ENTRIES + 1;
  const oldest = await prisma.promptCacheEntry.findMany({
    // Least recently HIT first: an entry that keeps answering is worth more than one
    // that was merely stored recently.
    orderBy: [{ lastHitAt: "asc" }, { createdAt: "asc" }],
    take: excess,
    select: { id: true },
  });
  await prisma.promptCacheEntry.deleteMany({ where: { id: { in: oldest.map((e) => e.id) } } });
}

/** Drop expired entries. Called on the write path and by the scheduler. */
export async function sweepCache(): Promise<number> {
  const { count } = await prisma.promptCacheEntry.deleteMany({ where: { expiresAt: { lt: new Date() } } });
  return count;
}

/**
 * Sweep on a timer.
 *
 * Launched at boot as well as on the interval: a container that has been replaced
 * several times may have accumulated entries whose TTL passed while it was down, and
 * `PROMPT_CACHE_SWEEP_MINUTES=0` disables the timer (the write path still evicts, so
 * the cap is honoured either way).
 */
let sweepTimer: ReturnType<typeof setInterval> | null = null;

export function startCacheSweep(): void {
  const minutes = Number(process.env.PROMPT_CACHE_SWEEP_MINUTES ?? 30);
  if (!Number.isFinite(minutes) || minutes <= 0) return;
  if (sweepTimer) return;
  const run = () => {
    void sweepCache().catch(() => {});
  };
  run();
  sweepTimer = setInterval(run, minutes * 60_000);
}

export async function purgeCache(): Promise<number> {
  const { count } = await prisma.promptCacheEntry.deleteMany({});
  return count;
}

/** What the cache has saved and how well it is working. */
export async function cacheOverview(limit = 50) {
  const now = new Date();
  const [entries, expired, aggregate, top] = await Promise.all([
    prisma.promptCacheEntry.count(),
    prisma.promptCacheEntry.count({ where: { expiresAt: { lt: now } } }),
    prisma.promptCacheEntry.aggregate({
      _sum: { hits: true, savedUsd: true },
    }),
    prisma.promptCacheEntry.findMany({
      orderBy: { hits: "desc" },
      take: limit,
      select: {
        id: true,
        model: true,
        provider: true,
        hits: true,
        savedUsd: true,
        promptText: true,
        createdAt: true,
        expiresAt: true,
      },
    }),
  ]);

  const hits = aggregate._sum.hits ?? 0;
  // `savedUsd` is stored per entry, so the total has to weight each by its hit count -
  // summing the column alone would count an entry once however often it answered.
  const perEntry = await prisma.promptCacheEntry.findMany({ select: { hits: true, savedUsd: true } });
  // `Decimal` arrives as an object, not a number, so it is coerced once here rather
  // than at every consumer.
  const savedUsd = perEntry.reduce((sum, e) => sum + Number(e.savedUsd ?? 0) * e.hits, 0);

  return {
    enabled: CACHE_ENABLED,
    ttlMs: CACHE_TTL_MS,
    maxEntries: CACHE_MAX_ENTRIES,
    entries,
    expired,
    hits,
    savedUsd,
    /** Requests counted by the gateway itself, so the UI can show a rate without SQL. */
    counters: { ...counters },
    entriesList: top.map((e) => ({
      ...e,
      // The stored prompt is truncated for display; a cache table is not a transcript.
      promptPreview: e.promptText.slice(0, 160),
      promptText: undefined,
    })),
  };
}

/**
 * In-process hit/miss counters.
 *
 * Counted here in addition to the rows because a hit is served without writing anything
 * except `hits`, so "misses" exist nowhere else - and a hit rate needs both numbers.
 */
const counters = { exact: 0, misses: 0, stored: 0 };
export function recordMiss(): void {
  counters.misses++;
}
export function recordStore(): void {
  counters.stored++;
}
export function bumpCounters(): void {
  counters.exact++;
}
export function cacheCounters(): { exact: number; misses: number; stored: number } {
  return { ...counters };
}
