export interface RateLimiterOptions {
  windowMs: number;
  maxRequests: number;
}

export interface RateLimitResult {
  allowed: boolean;
  remaining: number;
  resetAt: number;
}

/**
 * In-memory fixed-window rate limiter.
 *
 * Process-local by design. That is a real limitation, not an oversight: with N
 * replicas each admits up to `maxRequests` per window, so the effective ceiling
 * is N times the configured one. Making it exact needs shared state (Redis), and
 * that must not be added to this class behind the caller's back - a Redis round
 * trip whose failure mode is "fail open or fail closed" is a decision the caller
 * has to make. See `apps/api/src/middleware/protocol-auth.ts`, which documents
 * the per-replica semantics at the enforcement site.
 *
 * Two bugs lived here and are worth naming, because both were silent:
 *
 *  - `allowed` compared the window's COUNT against `windowMs` (a duration in
 *    milliseconds), not against `maxRequests`. Any limit below 1000 was
 *    therefore unreachable, so the limiter never blocked anything.
 *  - `windows` grew without bound: an entry was only ever replaced when its own
 *    key was used again, so a key seen once stayed forever. Under a gateway key
 *    per client that is a slow leak; under a key per request it is a fast one.
 */
export class RateLimiter {
  private windows = new Map<string, { count: number; resetAt: number }>();
  private windowMs: number;
  private maxRequests: number;

  constructor(opts: RateLimiterOptions) {
    this.windowMs = opts.windowMs;
    this.maxRequests = opts.maxRequests;
  }

  /** Check whether `key` is under its limit. Does NOT consume. */
  check(key: string): RateLimitResult {
    const now = Date.now();
    const window = this.currentWindow(key, now);
    return {
      allowed: window.count < this.maxRequests,
      remaining: Math.max(0, this.maxRequests - window.count),
      resetAt: window.resetAt,
    };
  }

  /** Consume one request. Call after `check()` confirmed it is allowed. */
  consume(key: string): void {
    const window = this.currentWindow(key, Date.now());
    window.count++;
  }

  /**
   * Check and consume in one step: the only correct way to call this pair, since
   * `check()` followed by `consume()` lets an unbounded number of callers see the
   * same `remaining` before any of them spends it.
   */
  tryConsume(key: string): boolean {
    const window = this.currentWindow(key, Date.now());
    if (window.count >= this.maxRequests) return false;
    window.count++;
    return true;
  }

  /** Keys currently tracked. Exposed so the pruning is testable. */
  get size(): number {
    return this.windows.size;
  }

  /**
   * The current window for `key`, creating it if absent and reaping expired
   * windows on the way.
   *
   * The reap is amortised over normal traffic rather than run on a timer: it
   * costs at most one pass per `windowMs`, and a limiter with no traffic has
   * nothing to forget. It only runs when a key is looked up, which is the same
   * moment a new entry would be added, so the map cannot grow past the number of
   * keys seen within roughly two windows.
   */
  private currentWindow(key: string, now: number): { count: number; resetAt: number } {
    const existing = this.windows.get(key);
    if (existing && now < existing.resetAt) return existing;

    if (this.windows.size > 0 && now >= this.nextSweepAt) {
      for (const [k, w] of this.windows) {
        if (now >= w.resetAt) this.windows.delete(k);
      }
      this.nextSweepAt = now + this.windowMs;
    }

    const fresh = { count: 0, resetAt: now + this.windowMs };
    this.windows.set(key, fresh);
    return fresh;
  }

  private nextSweepAt = 0;
}
