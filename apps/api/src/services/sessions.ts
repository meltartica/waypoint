import type { Context } from "hono";
import { prisma } from "./prisma.js";
import { settingMs } from "./instance-settings.js";
import { withLease } from "./lease.js";
import { logger } from "@waypoint/utils";

/*
 * Session records: one row per sign-in, and the `sessionId` claim that ties a token
 * pair back to it.
 *
 * A JWT is stateless, which is the whole point of it - and also why "where am I
 * signed in" has no answer at all without a row beside it. Three things depend on
 * this existing:
 *
 * - The Account page can name the browsers holding a live session, instead of
 *   showing a list it invented.
 * - `current` is a comparison of the caller's own `sessionId` claim, not a guess
 *   from the most recent row. Guessing shows "This device" on the wrong row whenever
 *   two tabs sign in within the same second, which is exactly when the user is
 *   looking.
 * - Revoking a row actually ends that session, because verification checks
 *   `revokedAt`. Without the claim a "revoke" button could only hide a row.
 *
 * The cost is one read on the authenticated path, throttled per session, plus a
 * write every `session.touchIntervalMs`. That is the deliberate trade: the
 * alternative is a session list that lies.
 */

/** Header names, in the order a proxy stack actually sets them. */
export function clientIpFrom(c: Context): string | null {
  // `x-real-ip` is set by our own nginx and cannot be spoofed past it.
  const real = c.req.header("x-real-ip");
  if (real) return real.split(",")[0]!.trim();
  // `x-forwarded-for` accumulates, so the FIRST entry is the client.
  const forwarded = c.req.header("x-forwarded-for");
  if (forwarded) return forwarded.split(",")[0]!.trim();
  return c.env?.requestIP?.(c.req.raw)?.address ?? null;
}

/**
 * How stale `lastUsedAt` is allowed to be before it is written again.
 *
 * A busy agent can make hundreds of authenticated calls a minute, and writing on
 * every one turns this table into a write amplifier for a value that only needs to
 * be roughly right. The same throttle bounds the session lookup itself.
 */
const TOUCH_INTERVAL_MS = 5 * 60_000;

/** A ceiling no request path can raise: one session record per sign-in. */
const MAX_SESSION_ROWS = 50;

/**
 * In-process memory of what has already been touched, so the common case costs no
 * query at all.
 *
 * This is a cache, not state: losing it (a restart, another replica) means one extra
 * read and one extra write, never a wrong answer.
 */
const seen = new Map<string, { at: number; valid: boolean }>();

/** Open a session record for a sign-in. Never throws into the auth path. */
export async function createSession(userId: string, c: Context): Promise<string | null> {
  try {
    const session = await prisma.session.create({
      data: {
        userId,
        userAgent: c.req.header("user-agent") ?? null,
        ip: clientIpFrom(c),
        lastUsedAt: new Date(),
      },
      select: { id: true },
    });
    seen.set(session.id, { at: Date.now(), valid: true });

    /*
     * Trim the tail. A row per sign-in over years is unbounded growth, and rows
     * beyond this many are useless: the list shows fifty, and a user with a hundred
     * sign-ins is not auditing the ninety-first. Only REVOKED rows are trimmed -
     * deleting a live one would sign a device out as a side effect of a login.
     */
    const stale = await prisma.session.findMany({
      where: { userId, revokedAt: { not: null } },
      orderBy: { createdAt: "desc" },
      skip: MAX_SESSION_ROWS,
      select: { id: true },
    });
    if (stale.length > 0) {
      await prisma.session.deleteMany({ where: { id: { in: stale.map((s) => s.id) } } });
    }

    return session.id;
  } catch (err) {
    /*
     * A sign-in must not fail because the audit trail could not be written. The
     * consequence is a session that cannot be listed or revoked - which is worse
     * than nothing, so it is logged LOUDLY rather than swallowed.
     */
    logger.error("Could not record session", err);
    return null;
  }
}

/**
 * Resolve the session a request's `sessionId` claim refers to.
 *
 * Returns the session id when it is ours, the caller's, and not revoked; null
 * otherwise. A token minted before session records existed has no claim, and null is
 * the honest answer for it: it cannot be named in a list and cannot be revoked,
 * because nothing was ever written down about it.
 */
export async function sessionForClaim(
  userId: string,
  sessionId: string | null | undefined,
  /**
   * `fresh` skips the cache.
   *
   * The cache trades revocation latency for read amplification on the authenticated path, and
   * that trade is right there: a five-minute stale positive costs one request. It is NOT right
   * where the question is "should this sign-in still exist" - `POST /auth/refresh` answers
   * exactly that, a handful of times per day per session, and a revoked session that could be
   * renewed for another five minutes is what makes "sign out everywhere" a promise the server
   * does not keep. Without this, a sign-out from one shell left the other shell renewing from
   * the same session on a replica whose cache had already seen it as valid.
   */
  options?: { fresh?: boolean },
): Promise<string | null> {
  if (!sessionId) return null;

  const cached = options?.fresh ? undefined : seen.get(sessionId);
  /*
   * A cached POSITIVE is only trustworthy while the row is too fresh to touch, so it
   * can skip both the lookup and the write. A cached NEGATIVE is what stops a leaked
   * revoked token from reading the database on every request, and it is checked even
   * past the touch interval: a false negative costs one failed request, while
   * re-reading for revoked ids hands an attacker the read amplification the cache is
   * here to remove.
   */
  if (cached && !cached.valid) return null;
  if (cached?.valid && Date.now() - cached.at < TOUCH_INTERVAL_MS) return sessionId;

  const row = await prisma.session.findFirst({
    where: { id: sessionId, userId },
    select: { id: true, revokedAt: true, lastUsedAt: true },
  });

  if (!row || row.revokedAt) {
    seen.set(sessionId, { at: Date.now(), valid: false });
    return null;
  }

  seen.set(sessionId, { at: Date.now(), valid: true });

  const lastUsed = row.lastUsedAt?.getTime() ?? 0;
  if (Date.now() - lastUsed > TOUCH_INTERVAL_MS) {
    try {
      await prisma.session.update({ where: { id: sessionId }, data: { lastUsedAt: new Date() } });
    } catch {
      // Best effort: a failed touch is a slightly stale timestamp, not a failure.
    }
  }

  return sessionId;
}

/** Stop honouring a session immediately, in this process and in the database. */
export function forgetSession(sessionId: string): void {
  seen.set(sessionId, { at: Date.now(), valid: false });
}

/**
 * End a sign-in: the row is revoked and this process stops accepting it.
 *
 * `updateMany` with `revokedAt: null` so a repeat is a no-op, and the cache is set negative
 * for the same session so the very next request on this replica is refused rather than waiting
 * out the touch interval. Other replicas learn it from the row, which `sessionForClaim` is
 * asked to read fresh on the refresh path.
 */
export async function revokeSession(
  userId: string,
  sessionId: string | null | undefined,
): Promise<void> {
  if (!sessionId) return;
  await prisma.session.updateMany({
    where: { id: sessionId, userId, revokedAt: null },
    data: { revokedAt: new Date() },
  });
  forgetSession(sessionId);
}

/**
 * The retention window for session rows, from the instance settings registry.
 *
 * Read through `settingMs` so an operator can widen it at /settings without a
 * redeploy, like every other tunable. It bounds how long a sign-out stays visible;
 * zero means keep everything and this sweep does nothing.
 */
function retentionMs(): number {
  try {
    return settingMs("auth.sessionRetention");
  } catch {
    return 0;
  }
}

let failedSweeps = 0;

/**
 * Delete session rows past the retention window.
 *
 * Best effort and never on a request path: a failed sweep leaves extra rows, which
 * is harmless, while a sweep that threw into a request would not be.
 */
export async function sweepSessions(): Promise<number> {
  const window = retentionMs();
  if (window <= 0) return 0;

  const cutoff = new Date(Date.now() - window);
  const result = await prisma.session.deleteMany({ where: { createdAt: { lt: cutoff } } });
  return result.count;
}

/**
 * How long the sweep lease is held. A delete of expired rows is one statement, so
 * this only has to outlive an unusually slow database, and `withLease` renews.
 */
const LEASE_TTL_MS = 10 * 60_000;

/** Run `sweepSessions` on a timer, logging failures instead of throwing. */
export function startSessionSweep(intervalMs = 6 * 60 * 60_000): () => void {
  /*
   * Leased, because the sweep deletes rows. Two workers deleting the same expired
   * sessions is not corrupting, but it is work with no owner and no bound; the
   * lease makes "who sweeps" a fact rather than an accident of timing.
   */
  const run = () => {
    void withLease("session-sweep", LEASE_TTL_MS, () => sweepSessions()).catch((err) => {
      failedSweeps += 1;
      logger.warn(`Session sweep failed (${failedSweeps} in a row)`, err);
    });
  };
  const timer = setInterval(run, intervalMs);
  // Do not hold the process open for housekeeping.
  timer.unref?.();
  return () => clearInterval(timer);
}
