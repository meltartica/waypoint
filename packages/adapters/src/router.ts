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
import { genericAdapter } from "./generic-adapter.js";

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

/**
 * Per-attempt observer, so the caller can react to WHICH account failed.
 *
 * The router is the only place that knows which account a failure belonged to:
 * it swallows the error and moves on, so by the time the caller sees anything the
 * account is gone. Quarantining a dead credential needs that identity, and it
 * cannot be re-derived afterwards.
 *
 * Optional, and absent by default, because routing must work with no observer.
 */
export interface RouteObserver {
  /** Called just before an account is attempted. */
  onAttempt?(account: Account): void;
  /** Called after an account's attempt failed, before the router moves on. */
  onFailure?(account: Account, err: unknown): void;
}

/**
 * A caller-side cancellation, as opposed to a provider failure.
 *
 * The distinction matters for more than messaging. An aborted request must not
 * be retried, must not be counted as an attempt against the account that was
 * mid-flight, and must not be answered by failing over to the next account:
 * every one of those turns "the user pressed Stop" into additional upstream
 * work. Each SDK spells the cancellation differently (the OpenAI SDK uses
 * `APIUserAbortError`, whose `name` is `AbortError`; a raw `fetch` throws a
 * `DOMException`; undici uses code `ABORT_ERR`), so all three are checked, and
 * the signal itself is the tie-breaker.
 */
export function isAbortError(err: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted) return true;
  const e = err as any;
  return (
    e?.name === "AbortError" ||
    e?.name === "APIUserAbortError" ||
    e?.code === "ABORT_ERR" ||
    e?.type === "aborted"
  );
}

/** The error to surface for a cancelled request. */
export function abortError(signal?: AbortSignal): Error {
  const reason = signal?.reason;
  if (reason instanceof Error) return reason;
  return Object.assign(new Error("Request aborted by the caller"), {
    name: "AbortError",
    status: 499,
  });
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
   * The adapter for an account, falling back to the generic OpenAI-compatible one.
   *
   * The fallback is what makes the catalogue's 329 providers actionable: an account created for a
   * provider this build has no spec for is routed instead of skipped, and a provider that later
   * gains a spec wins automatically because the registry is checked first.
   */
  private adapterFor(provider: ProviderName): ProviderAdapter | undefined {
    return this.adapters.get(provider) ?? genericAdapter(provider);
  }

  /**
   * Route a chat request through the fallback chain.
   * Tries providers in order, applying exponential backoff on transient errors.
   */
  async route(
    request: ChatRequest,
    accounts: Account[],
    chain: FallbackChain,
    observer?: RouteObserver,
  ): Promise<{ response: ChatResponse; account: Account }> {
    const ordered = this.orderAccounts(accounts, chain);
    let lastError: unknown = null;

    for (const account of ordered) {
      const adapter = this.adapterFor(account.provider);
      if (!adapter) continue;

      // Checked per account, not once: an abort can arrive while an earlier
      // attempt is running, and the next account must not be contacted for a
      // caller that is already gone.
      if (request.signal?.aborted) throw abortError(request.signal);

      observer?.onAttempt?.(account);
      try {
        const response = await exponentialBackoff(
          () => adapter.chat(request, account),
          {
            maxRetries: chain.maxRetries,
            baseDelayMs: 500,
            maxDelayMs: 10_000,
            factor: 2,
            jitter: true,
            signal: request.signal,
          },
        );
        return { response, account };
      } catch (err) {
        // A cancellation is not this account's fault, so it is neither reported
        // to the observer (which quarantines on deterministic failures) nor
        // followed by a fallback attempt.
        if (isAbortError(err, request.signal)) throw abortError(request.signal);
        // Provider failed — remember it so the caller can record the real status
        // (a bare "exhausted" message throws away the 400/429/500 that mattered).
        lastError = err;
        observer?.onFailure?.(account, err);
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
    observer?: RouteObserver,
  ): AsyncGenerator<StreamChunk> {
    const ordered = this.orderAccounts(accounts, chain);
    let lastError: unknown = null;
    /** Whether any chunk has already reached the caller. */
    let emitted = false;

    for (const account of ordered) {
      const adapter = this.adapterFor(account.provider);
      if (!adapter?.stream) continue;

      if (request.signal?.aborted) throw abortError(request.signal);

      observer?.onAttempt?.(account);
      try {
        for await (const chunk of adapter.stream(request, account)) {
          emitted = true;
          yield chunk;
        }
        return;
      } catch (err) {
        // Propagated, never retried or failed over: see `isAbortError`.
        if (isAbortError(err, request.signal)) throw abortError(request.signal);
        lastError = err;
        observer?.onFailure?.(account, err);
        /*
         * Fallback is only available BEFORE output starts.
         *
         * A stream that broke halfway has already sent the caller part of an
         * answer. Moving on to the next account regenerates from the beginning,
         * so the client receives the opening of the reply twice — two unrelated
         * generations stitched into one transcript. Once a chunk has gone out,
         * the failure is reported rather than papered over.
         */
        if (emitted) throw err;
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
