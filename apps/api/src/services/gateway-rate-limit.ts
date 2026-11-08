import { RateLimiter } from "@waypoint/utils";

/**
 * Per-gateway-key request rate limiting.
 *
 * Policy lives on the credential (`GatewayKey.rateLimits`), not in this file:
 * `{ "requests": 100, "window": "1m" }`. A key with no `rateLimits` is not
 * limited, so the column being empty means "no policy" rather than "a limit of
 * zero", and nothing changes for existing keys.
 *
 * Process-local, and that is stated rather than hidden: with N replicas each
 * admits up to `requests` per window, so the effective allowance is N x the
 * configured one. Exact enforcement needs a shared counter (Redis), which is a
 * deliberate non-goal here - it would put a network round trip in front of every
 * gateway request, and its failure mode (fail open or reject all traffic?) is a
 * decision that belongs to whoever needs the exactness. The numbers that matter
 * for abuse - a key issuing thousands of requests a minute - are still bounded,
 * just at a multiple of the configured value while more than one replica runs.
 */

export interface RateLimitSpec {
  requests: number;
  windowMs: number;
}

export interface RateLimitOutcome {
  allowed: boolean;
  /** Seconds until the window resets. Only meaningful when `allowed` is false. */
  retryAfterSeconds: number;
  limit?: number;
}

/** `1m`, `30s`, `2h`, `1d`, `500ms`, or a bare number of SECONDS. */
function parseWindow(value: unknown): number | null {
  if (typeof value === "number") {
    // A bare number is seconds: `{ requests: 100, window: 60 }` reads as a minute,
    // and 60 milliseconds would be a limit nobody could stay under.
    return Number.isFinite(value) && value > 0 ? Math.floor(value * 1000) : null;
  }
  if (typeof value !== "string") return null;

  const match = /^\s*(\d+(?:\.\d+)?)\s*(ms|s|m|h|d)?\s*$/i.exec(value);
  if (!match) return null;

  const amount = Number(match[1]);
  if (!Number.isFinite(amount) || amount <= 0) return null;

  const unit = (match[2] ?? "s").toLowerCase();
  const scale: Record<string, number> = { ms: 1, s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000 };
  return Math.floor(amount * scale[unit]);
}

/**
 * Read a stored policy.
 *
 * Anything malformed returns null, which means "not limited". The alternative -
 * rejecting the request - would turn a typo in a JSON column into an outage for
 * that key, and the value is written by the dashboard, not by the caller.
 *
 * A **string** that parses to an object is accepted, because that is what a JSON
 * column contains when a row is written by anything other than Prisma (a script, a
 * migration, a SQL import: `'"{\"requests\":3}"'::jsonb` stores a quoted string,
 * not an object). The failure mode of not accepting it is the worst kind -
 * enforcement silently disappears while the dashboard still shows a limit - and
 * accepting it costs one parse. Anything that is neither an object nor a
 * JSON-encoded object is still ignored.
 */
export function parseRateLimitSpec(value: unknown): RateLimitSpec | null {
  let candidate = value;

  if (typeof candidate === "string") {
    try {
      candidate = JSON.parse(candidate);
    } catch {
      return null;
    }
  }

  if (!candidate || typeof candidate !== "object" || Array.isArray(candidate)) return null;

  const raw = candidate as { requests?: unknown; window?: unknown };
  const requests = Number(raw.requests);
  if (!Number.isFinite(requests) || requests < 1) return null;

  const windowMs = parseWindow(raw.window);
  if (windowMs === null) return null;

  return { requests: Math.floor(requests), windowMs };
}

/**
 * One limiter per gateway key, reused across requests.
 *
 * Constructing a limiter per request would defeat it entirely: the window state
 * is the whole point, and a fresh instance starts every request at zero. Keyed by
 * gateway key id, so the map is bounded by the number of keys rather than by
 * traffic.
 */
const limiters = new Map<string, { limiter: RateLimiter; signature: string }>();

let throttled = 0;

export function rateLimitSnapshot(): { trackedKeys: number; throttled: number } {
  return { trackedKeys: limiters.size, throttled };
}

/**
 * Forget one limiter's window.
 *
 * Used when a limit is EDITED, so the new numbers apply immediately. Without it a
 * lowered limit inherits a count that was accumulated under the old one, and a
 * raised limit inherits "already used up" - both wrong, and both invisible until
 * someone wonders why their change did nothing.
 */
export function resetRateLimit(registryKey: string): void {
  limiters.delete(registryKey);
}

export function enforceRateLimit(
  gatewayKeyId: string | null,
  storedLimits: unknown,
): RateLimitOutcome {
  // A dashboard JWT has no key behind it and therefore no per-key policy.
  if (!gatewayKeyId) return { allowed: true, retryAfterSeconds: 0 };

  const spec = parseRateLimitSpec(storedLimits);
  if (!spec) return { allowed: true, retryAfterSeconds: 0 };

  const signature = `${spec.requests}/${spec.windowMs}`;
  let entry = limiters.get(gatewayKeyId);
  if (!entry || entry.signature !== signature) {
    // A policy edit takes effect on the next request, and resets the window.
    // Keeping the old count under a new limit would be wrong in both directions:
    // raising the limit would inherit "already used up", and lowering it would
    // admit traffic the new limit forbids.
    entry = { limiter: new RateLimiter({ windowMs: spec.windowMs, maxRequests: spec.requests }), signature };
    limiters.set(gatewayKeyId, entry);
  }

  const result = entry.limiter.check(gatewayKeyId);
  if (!result.allowed) {
    throttled++;
    return {
      allowed: false,
      retryAfterSeconds: Math.max(1, Math.ceil((result.resetAt - Date.now()) / 1000)),
      limit: spec.requests,
    };
  }

  entry.limiter.consume(gatewayKeyId);
  return { allowed: true, retryAfterSeconds: 0 };
}
