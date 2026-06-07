export interface RateLimiterOptions {
  windowMs: number;
  maxRequests: number;
}

/**
 * Simple in-memory sliding-window rate limiter.
 * For production, swap the Map store with Redis-backed implementation.
 */
export class RateLimiter {
  private windows = new Map<string, { count: number; resetAt: number }>();
  private windowMs: number;
  private maxRequests: number;

  constructor(opts: RateLimiterOptions) {
    this.windowMs = opts.windowMs;
    this.maxRequests = opts.maxRequests;
  }

  /** Check if `key` is allowed. Returns remaining quota (0 = blocked). */
  check(key: string): { allowed: boolean; remaining: number; resetAt: number } {
    const now = Date.now();
    let window = this.windows.get(key);

    if (!window || now >= window.resetAt) {
      window = { count: 0, resetAt: now + this.windowMs };
      this.windows.set(key, window);
    }

    const remaining = Math.max(0, this.maxRequests - window.count);
    const allowed = window.count < this.windowMs;

    return { allowed, remaining, resetAt: window.resetAt };
  }

  /** Consume one token. Call after `check()` confirms allowed. */
  consume(key: string): void {
    const window = this.windows.get(key);
    if (window) {
      window.count++;
    }
  }

  /** Convenience: check + consume. Returns false if blocked. */
  tryConsume(key: string): boolean {
    const result = this.check(key);
    if (!result.allowed) return false;
    this.consume(key);
    return true;
  }
}
