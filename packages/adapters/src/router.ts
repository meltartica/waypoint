import type {
  ProviderName,
  ChatRequest,
  ChatResponse,
  Account,
  ProviderAdapter,
  RoutingStrategy,
  FallbackChain,
} from "@waypoint/types";
import { exponentialBackoff } from "@waypoint/utils";

export class ProviderRouter {
  private adapters = new Map<ProviderName, ProviderAdapter>();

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
  ): Promise<ChatResponse> {
    const ordered = this.orderAccounts(accounts, chain);

    for (const account of ordered) {
      const adapter = this.adapters.get(account.provider);
      if (!adapter) continue;

      try {
        const response = await exponentialBackoff(
          () => adapter.chat(request, account),
          { maxRetries: chain.maxRetries, baseDelayMs: 500, maxDelayMs: 10_000, factor: 2, jitter: true },
        );
        return response;
      } catch (err) {
        // Provider failed — try next in chain
        console.warn(`Provider ${account.provider} failed:`, err);
        continue;
      }
    }

    throw new Error("All providers in fallback chain exhausted");
  }

  /**
   * Stream a chat request through the first available provider.
   */
  async *stream(
    request: ChatRequest,
    accounts: Account[],
    chain: FallbackChain,
  ): AsyncGenerator<string> {
    const ordered = this.orderAccounts(accounts, chain);

    for (const account of ordered) {
      const adapter = this.adapters.get(account.provider);
      if (!adapter?.stream) continue;

      try {
        for await (const chunk of adapter.stream(request, account)) {
          yield chunk.delta;
        }
        return;
      } catch (err) {
        console.warn(`Streaming from ${account.provider} failed:`, err);
        continue;
      }
    }

    throw new Error("All providers exhausted for streaming");
  }

  private orderAccounts(accounts: Account[], chain: FallbackChain): Account[] {
    switch (chain.strategy) {
      case "priority":
        // Respect the order in chain.providers
        return chain.providers
          .map((p) => accounts.find((a) => a.provider === p && a.active))
          .filter(Boolean) as Account[];

      case "round_robin": {
        const now = Date.now();
        const idx = now % accounts.length;
        const active = accounts.filter((a) => a.active);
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
