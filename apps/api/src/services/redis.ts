import Redis from "ioredis";

/*
 * Redis is used for exactly ONE thing here: telling the other api replicas that
 * the model catalog changed. Nothing else in this gateway needs shared state,
 * and adding a dependency on Redis for anything on the chat path would put a
 * network hop in front of every request for no gain.
 *
 * It is therefore OPTIONAL, and genuinely so:
 *
 *  - `REDIS_URL` unset means no client is created at all. A single-process
 *    deployment has no other replica to tell, and connecting anyway would mean a
 *    stack that runs fine without Redis still logging connection errors forever.
 *  - Every call is best-effort. A failed publish costs at most the cache TTL
 *    (MODEL_CATALOG_TTL_MS, 10s) of extra staleness on another replica, which is
 *    strictly better than failing the write that triggered it.
 *  - The client is created LAZILY and once. Creating it at module load meant a
 *    connection per import site, and an idle connection when nothing used it.
 */

const redisUrl = process.env.REDIS_URL;

/** The channel catalog invalidations travel on. */
const CATALOG_CHANNEL = "waypoint:model-catalog";

/**
 * The channel account benches travel on.
 *
 * A bench is NOT a cache invalidation, and it needs the opposite failure
 * behaviour: a missed invalidation costs a stale listing for a few seconds, while
 * a missed bench means a replica keeps paying for an account that another replica
 * has already proven dead. It is still best-effort on publish (the local bench is
 * applied first, and each replica also learns from its own failures), but the
 * message carries an ABSOLUTE expiry so a late delivery cannot extend a bench.
 *
 * One-directional on purpose: a bench is only ever ADDED. Nothing removes one
 * early, so there is no "clear" action to broadcast and no way for two replicas
 * to disagree about whether an account is out.
 */
const BENCH_CHANNEL = "waypoint:account-bench";

export interface BenchMessage {
  accountId?: string;
  reason?: string;
  /** Absolute epoch ms. Absolute, not a duration, so delivery delay is harmless. */
  until?: number;
  /** The replica that sent it, so a replica can ignore its own echo. */
  origin: string;
}

/**
 * Identifies this process, so a replica can ignore its own broadcast.
 *
 * The hostname is the container id under Docker (stable per replica); pid and a
 * random suffix cover several processes sharing a host.
 */
const replicaId = `${process.env.HOSTNAME ?? "local"}:${process.pid}:${Math.random().toString(36).slice(2, 8)}`;

let client: Redis | null = null;
/** Suppresses the "Redis unavailable" warning to once per outage. */
let warnedOffline = false;

function getRedis(): Redis | null {
  if (!redisUrl) return null;
  if (client) return client;

  client = new Redis(redisUrl, {
    maxRetriesPerRequest: 3,
    retryStrategy(times) {
      return Math.min(times * 200, 2000);
    },
    /*
     * Queuing is off so a command issued while Redis is unreachable fails
     * immediately instead of being held and replayed minutes later. A catalog
     * invalidation that arrives late is worse than one that never arrives: it
     * would drop a cache that has since been rebuilt with newer data.
     */
    enableOfflineQueue: false,
  });

  client.on("error", (err) => {
    // Loud once, then quiet: ioredis retries forever, so a warning per retry
    // would flood the log of a stack that is otherwise serving correctly.
    if (!warnedOffline) {
      warnedOffline = true;
      console.warn(`Redis unavailable (${err.message}); replicas will not share catalog invalidations.`);
    }
  });

  client.on("connect", () => {
    warnedOffline = false;
    console.log("✅ Connected to Redis");
  });

  return client;
}

/** True when cross-replica invalidation is configured. For diagnostics/tests. */
export function catalogChannelEnabled(): boolean {
  return Boolean(redisUrl);
}

export function redisReplicaId(): string {
  return replicaId;
}

/**
 * Tell the other replicas that the model catalog cache is stale.
 *
 * Fire-and-forget on purpose. The local cache is already dropped by the caller
 * before this runs, so a publish failure delays only the OTHER replicas, and
 * only until their own TTL expires.
 */
export function publishCatalogInvalidation(): void {
  const r = getRedis();
  if (!r) return;
  try {
    const pending = r.publish(CATALOG_CHANNEL, replicaId);
    // `enableOfflineQueue: false` makes this reject rather than queue.
    void pending.catch(() => {});
  } catch {
    // Synchronously unconfigured/closed client.
  }
}

let subscribed = false;

/**
 * Drop the local cache whenever another replica publishes.
 *
 * `onInvalidate` is the local half of the invalidation (clearing `cached` and
 * bumping the cache generation). It is passed in rather than imported so this
 * module never depends on the catalog, keeping Redis purely a transport.
 *
 * Queueing is ON here, unlike the publisher. `startCatalogInvalidationListener`
 * runs during boot, before the socket is up, so with queueing off the SUBSCRIBE
 * was rejected outright ("Stream isn't writeable and enableOfflineQueue options
 * is false") and cross-replica invalidation was silently dead - nothing logged a
 * failure the caller could act on and the listener simply never fired. A queued
 * SUBSCRIBE is exactly what is wanted: it applies as soon as the connection is
 * ready.
 */
export function startCatalogInvalidationListener(onInvalidate: () => void): void {
  if (subscribed) return;
  const base = getRedis();
  if (!base) return;
  subscribed = true;

  /*
   * A subscriber needs its own connection: a client in subscribe mode cannot
   * issue ordinary commands, and reusing the publisher for both would make every
   * publish fail once the first subscribe landed.
   */
  const sub = base.duplicate({ enableOfflineQueue: true });
  sub.on("error", () => {
    // The subscriber is a best-effort optimisation; the local TTL is the fallback.
  });
  sub.on("message", (channel, message) => {
    if (channel !== CATALOG_CHANNEL) return;
    // Our own broadcast echoes back to us; the caller already invalidated.
    if (message === replicaId) return;
    onInvalidate();
  });

  void sub
    .subscribe(CATALOG_CHANNEL)
    .then(() => {
      console.log(`✅ Subscribed to ${CATALOG_CHANNEL} for cross-replica invalidation`);
    })
    .catch((err) => {
      subscribed = false;
      console.warn(`Could not subscribe to ${CATALOG_CHANNEL}: ${err?.message ?? err}`);
    });
}

/**
 * Share a bench with the other replicas.
 *
 * Best-effort, like the catalog channel: the caller applies it locally first, so a
 * publish failure degrades to the behaviour this replaced (each replica learns
 * only from its own failures) rather than losing the bench.
 */
export function publishBench(message: Omit<BenchMessage, "origin">): void {
  const r = getRedis();
  if (!r) return;
  try {
    const pending = r.publish(BENCH_CHANNEL, JSON.stringify({ ...message, origin: replicaId }));
    void pending.catch(() => {});
  } catch {
    // Synchronously unconfigured/closed client.
  }
}

let benchSubscribed = false;

/**
 * Apply benches published by other replicas.
 *
 * A second subscriber connection rather than sharing the catalog one: both
 * listeners are independent, and one channel's failure to subscribe must not take
 * the other down.
 */
export function startBenchListener(onMessage: (message: BenchMessage) => void): void {
  if (benchSubscribed) return;
  const base = getRedis();
  if (!base) return;
  benchSubscribed = true;

  const sub = base.duplicate({ enableOfflineQueue: true });
  sub.on("error", () => {
    // Best-effort: without it each replica benches on its own evidence.
  });
  sub.on("message", (channel, message) => {
    if (channel !== BENCH_CHANNEL) return;
    try {
      const parsed = JSON.parse(message) as BenchMessage;
      // Our own broadcast echoes back; the caller already applied it.
      if (!parsed || parsed.origin === replicaId) return;
      onMessage(parsed);
    } catch {
      // A malformed message is dropped: it is a hint from a peer, not a command.
    }
  });

  void sub
    .subscribe(BENCH_CHANNEL)
    .then(() => {
      console.log(`✅ Subscribed to ${BENCH_CHANNEL} to share account benches`);
    })
    .catch((err) => {
      benchSubscribed = false;
      console.warn(`Could not subscribe to ${BENCH_CHANNEL}: ${err?.message ?? err}`);
    });
}
