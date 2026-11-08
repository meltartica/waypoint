/**
 * A cross-replica lease for background work.
 *
 * Every scheduler and sweep in this process already guards against overlapping
 * itself with a module-level boolean. That guard answers one question only: "is a
 * sweep already running in THIS process". It says nothing about a second
 * container, and there are two routine ways a second one appears:
 *
 *   - `docker compose up -d --scale worker=2`, or
 *   - a rolling restart, where the old and the new container are both alive for a
 *     few seconds and both own a live timer.
 *
 * Without a shared lock each of those runs every due task twice, sends two
 * notifications for one expiring credential, and bills a provider for both.
 *
 * The lock is one Redis key per job: whoever sets it with `NX` owns the tick. It
 * is released in a `finally` rather than left to expire, so the normal cadence is
 * never blocked by the previous holder; the TTL exists for a holder that DIED
 * mid-tick, and is therefore generously longer than one tick. A long tick (a task
 * sweep can run 20 tasks of up to 5 minutes each) renews while it works, because a
 * TTL that expires under a live owner hands the same work to a second process.
 *
 * Failure policy: an unreachable Redis means NOBODY acquires the lease, and the
 * job is skipped rather than run unlocked. For this class of work a missed tick is
 * a retry in 60 seconds, while an unlocked run is a duplicate charge. Redis being
 * down already breaks catalog invalidation, so this is not a new dependency on the
 * serving path - it is a new reason to notice.
 */
import { randomUUID } from "node:crypto";
import Redis from "ioredis";

const KEY_PREFIX = "waypoint:lease:";

/** Renew at half the TTL, so one lost renewal is not yet an expired lease. */
const RENEW_FRACTION = 2;

const RELEASE_LUA = `
if redis.call("get", KEYS[1]) == ARGV[1] then
  return redis.call("del", KEYS[1])
else
  return 0
end
`;

const RENEW_LUA = `
if redis.call("get", KEYS[1]) == ARGV[1] then
  return redis.call("pexpire", KEYS[1], ARGV[2])
else
  return 0
end
`;

let client: Redis | null = null;
let warnedUnavailable = false;

/**
 * The command connection this module needs, which `services/redis.ts` does not
 * provide: that one is pub/sub, fire-and-forget, and never awaits a reply. A lease
 * needs awaited commands and a real failure signal, so it gets its own client.
 */
function getClient(): Redis | null {
  const url = process.env.REDIS_URL?.trim();
  if (!url) return null;
  if (client) return client;
  const connection = new Redis(url, {
    /*
     * Queue commands, but never for long. An offline queue with no ceiling is how a
     * lease hangs a tick: `SET NX` would wait for a reconnect that may never come.
     * Refusing to queue is the other failure - the FIRST command of the process then
     * races the connect and fails with "Stream isn't writeable", which is exactly
     * what the worker logged on its first boot. So: queue, and put a hard deadline on
     * every command instead.
     */
    commandTimeout: 2_000,
    enableOfflineQueue: true,
    maxRetriesPerRequest: 1,
    // Reconnect forever but back off, so a Redis restart does not turn every tick
    // into an immediate error for a minute.
    retryStrategy: (attempt) => Math.min(attempt * 500, 5_000),
  });
  // ioredis emits `error` on every failed reconnect; without a listener Bun treats
  // that as an unhandled error and takes the process down over a monitor problem.
  connection.on("error", () => {});
  client = connection;
  return client;
}

export type LeaseOutcome = "acquired" | "busy" | "unavailable";

/**
 * Run `fn` only if this process wins the named lease.
 *
 * `busy` and `unavailable` are both "did nothing this tick" and are not errors: the
 * caller's cadence retries. They are distinguished only so the log can tell a
 * healthy hand-off from a broken Redis.
 */
export async function withLease<T>(
  name: string,
  ttlMs: number,
  fn: () => Promise<T>,
): Promise<LeaseOutcome> {
  const connection = getClient();
  if (!connection) return "unavailable";

  const key = `${KEY_PREFIX}${name}`;
  const token = randomUUID();

  let won: string | null;
  try {
    won = await connection.set(key, token, "PX", ttlMs, "NX");
  } catch (err) {
    if (!warnedUnavailable) {
      warnedUnavailable = true;
      console.warn(
        `Background work is paused: the lease store is unreachable (${(err as Error)?.message ?? err}). ` +
          "This process will not run a sweep it cannot prove is exclusive.",
      );
    }
    return "unavailable";
  }
  if (won !== "OK") return "busy";
  warnedUnavailable = false;

  // A tick can outlive the TTL. Renewal is what keeps the lease truthful instead of
  // merely long, so a second process cannot start the same work while this one is
  // still inside it.
  const renewEvery = Math.max(Math.floor(ttlMs / RENEW_FRACTION), 1_000);
  let lost = false;
  const renewer = setInterval(() => {
    void connection
      .eval(RENEW_LUA, 1, key, token, String(ttlMs))
      .then((held) => {
        if (Number(held) === 0) {
          lost = true;
          console.warn(
            `Lost the "${name}" lease while it was still running. Another process may now also be running it.`,
          );
        }
      })
      .catch(() => {});
  }, renewEvery);
  renewer.unref?.();

  try {
    await fn();
  } finally {
    clearInterval(renewer);
    try {
      await connection.eval(RELEASE_LUA, 1, key, token);
    } catch {
      // The TTL is the fallback. A failed release costs one skipped tick, not a stall.
    }
  }

  return lost ? "busy" : "acquired";
}
