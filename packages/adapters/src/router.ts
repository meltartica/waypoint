import type {
  ProviderName,
  ChatRequest,
  ChatResponse,
  Account,
  ProviderAdapter,
  RoutingStrategy,
  FallbackChain,
  StreamChunk,
} from "@waypoint/types";
import { exponentialBackoff } from "@waypoint/utils";

/**
 * Best-effort HTTP status from a provider error.
 *
 * SDK errors (OpenAI/Anthropic/Groq…) carry the upstream status on `.status`;
 * some carry `.statusCode`, and fetch-based ones nest it under `.response`. The
 * router previously discarded the error entirely and threw a generic message, so
 * a 400/429/500 from a provider was never recorded anywhere.
 */
export function upstreamStatus(err: unknown): number | null {
  const e = err as any;
  const candidates = [e?.status, e?.statusCode, e?.response?.status];
  for (const c of candidates) {
    if (typeof c === "number" && c >= 100 && c < 600) return c;
  }
  return null;
}

export class ProviderRouter {
  private adapters = new Map<ProviderName, ProviderAdapter>();
  // Round-robin cursor per priority level (in-memory; resets on restart)
  private rrCounters = new Map<number, number>();

  registerAdapter(adapter: ProviderAdapter): void {
    this.adapters.set(adapter.name, adapter);
  }

  getAdapter(provider: ProviderName): ProviderAdapter | undefined {
    return this.adapters.get(provider);
  }

  /**
   * Route a chat request through the fallback chain.
   * Tries providers in order, applying exponential backoff on transient errors.
   */
  async route(
    request: ChatRequest,
    accounts: Account[],
    chain: FallbackChain,
  ): Promise<{ response: ChatResponse; account: Account }> {
    const ordered = this.orderAccounts(accounts, chain);
    let lastError: unknown = null;

    for (const account of ordered) {
      const adapter = this.adapters.get(account.provider);
      if (!adapter) continue;

      try {
        const response = await exponentialBackoff(
          () => adapter.chat(request, account),
          { maxRetries: chain.maxRetries, baseDelayMs: 500, maxDelayMs: 10_000, factor: 2, jitter: true },
        );
        return { response, account };
      } catch (err) {
        // Provider failed — remember it so the caller can record the real status
        // (a bare "exhausted" message throws away the 400/429/500 that mattered).
        lastError = err;
        console.warn(`Provider ${account.provider} failed:`, err);
        continue;
      }
    }

    throw Object.assign(new Error("All providers in fallback chain exhausted"), {
      cause: lastError ?? undefined,
      status: upstreamStatus(lastError) ?? 502,
    });
  }

  /**
   * Stream a chat request through the first available provider.
   *
   * Yields structured `StreamChunk`s. Adapters that cannot stream are skipped, so
   * the caller must be prepared to fall back to `route()` when none remain.
   */
  async *stream(
    request: ChatRequest,
    accounts: Account[],
    chain: FallbackChain,
  ): AsyncGenerator<StreamChunk> {
    const ordered = this.orderAccounts(accounts, chain);
    let lastError: unknown = null;

    for (const account of ordered) {
      const adapter = this.adapters.get(account.provider);
      if (!adapter?.stream) continue;

      try {
        for await (const chunk of adapter.stream(request, account)) {
          yield chunk;
        }
        return;
      } catch (err) {
        lastError = err;
        console.warn(`Streaming from ${account.provider} failed:`, err);
        continue;
      }
    }

    throw Object.assign(new Error("All providers exhausted for streaming"), {
      cause: lastError ?? undefined,
      status: upstreamStatus(lastError) ?? 502,
    });
  }

  private orderAccounts(accounts: Account[], chain: FallbackChain): Account[] {
    switch (chain.strategy) {
      case "priority": {
        const active = accounts.filter((a) => a.active);
        // Group active accounts by priority (1 = highest), sorted ascending
        const groups = new Map<number, Account[]>();
        for (const account of active) {
          const p = account.priority ?? 0;
          const bucket = groups.get(p) ?? [];
          bucket.push(account);
          groups.set(p, bucket);
        }
        const ordered: Account[] = [];
        for (const [p, bucket] of [...groups.entries()].sort((a, b) => a[0] - b[0])) {
          if (bucket.length === 1) {
            ordered.push(bucket[0]);
            continue;
          }
          // Same priority → round-robin between the bucket's accounts
          const idx = (this.rrCounters.get(p) ?? 0) % bucket.length;
          this.rrCounters.set(p, idx + 1);
          ordered.push(...bucket.slice(idx), ...bucket.slice(0, idx));
        }
        return ordered;
      }

      case "round_robin": {
        const active = accounts.filter((a) => a.active);
        if (!active.length) return [];
        // Sequential cursor (in-memory; resets on restart)
        const idx = (this.rrCounters.get(0) ?? 0) % active.length;
        this.rrCounters.set(0, idx + 1);
        return [...active.slice(idx), ...active.slice(0, idx)];
      }

      case "cost_optimized":
        // Sort by cheapest first (placeholder — real impl uses pricing data)
        return accounts.filter((a) => a.active);

      case "latency_optimized":
        // Sort by most recently used (proxy for low latency)
        return accounts
          .filter((a) => a.active)
          .sort((a, b) => {
            const aTime = a.lastUsedAt ? new Date(a.lastUsedAt).getTime() : 0;
            const bTime = b.lastUsedAt ? new Date(b.lastUsedAt).getTime() : 0;
            return bTime - aTime;
          });

      case "weighted":
      default:
        return accounts.filter((a) => a.active);
    }
  }
}
