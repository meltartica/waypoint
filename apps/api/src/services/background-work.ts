/**
 * The timers that must happen exactly once, gathered so a container can own them.
 *
 * Two kinds of loop exist in this process and they are NOT interchangeable:
 *
 *  - **Per-replica loops stay in the API.** `startModelCatalogSync` and
 *    `startQuarantineSync` subscribe to Redis so that one replica's finding reaches
 *    the others, and `startCacheSweep` sweeps a cache that lives in this process's
 *    memory. Running those in the worker would leave every API replica's cache
 *    unswept and every API replica deaf to the others.
 *
 *  - **Once-only loops live here.** These do something the world can observe: a
 *    provider call that is billed, a webhook that is delivered, a delete that is
 *    the point of the loop. Multiplying them by the replica count multiplies the
 *    side effects, so they belong to one process.
 *
 * Each of them also takes a Redis lease (see `lease.ts`), which is what makes a
 * second worker - from `--scale worker=2`, or from an old and a new container
 * overlapping during a restart - safe rather than a duplicate-charge bug. That is
 * belt and braces on purpose: the compose file says "one worker", and a comment is
 * not an invariant.
 */
import { startPriceSnapshotScheduler, stopPriceSnapshotScheduler } from "./prices-scheduler.js";
import { startTaskScheduler, stopTaskScheduler } from "./task-scheduler.js";
import { startSessionSweep } from "./sessions.js";
import { startCredentialSweep } from "./webhooks.js";
import { startOidcSweep } from "./oidc-sweep.js";
import { sampleHealthNow } from "../routes/health.js";

function startHealthMonitor(): void {
  const interval = Number(process.env.HEALTH_MONITOR_INTERVAL_MS ?? 60_000);
  void sampleHealthNow();
  setInterval(() => void sampleHealthNow(), interval).unref();
}

/**
 * Start every once-only loop. Call at most once per process, after the instance
 * settings snapshot is loaded: the price interval and the schedule wording are both
 * read from it, and a timers-first boot would compute their defaults instead.
 */
export function startBackgroundWork(): void {
  /*
   * The price snapshot first. `buildModelCatalog` can only name and route a model
   * that has a `ModelPrice` row, so a fresh or stale database makes models
   * invisible and unroutable until this has run at least once.
   */
  startPriceSnapshotScheduler();

  /*
   * Then due tasks. Delayed internally by 15s so it does not stampede the same
   * connection pool as the snapshot refresh above.
   */
  startTaskScheduler();

  // Housekeeping: expired sessions, expiring credentials (which SENDS), SSO rows.
  startSessionSweep();
  startCredentialSweep();
  startOidcSweep();

  // Status monitoring: once a minute, even when nobody has /health open.
  startHealthMonitor();
}

/**
 * Stop what can be stopped.
 *
 * The three sweeps return no stopper because each is built around a bare
 * `setInterval` that is `unref`'d, so it cannot outlive the process anyway. This
 * exists for the two that hold real work: a shutdown should not begin while a task
 * sweep is mid-run, and a price refresh that is halfway through an upsert is worse
 * to interrupt than to let finish.
 */
export function stopBackgroundWork(): void {
  stopTaskScheduler();
  stopPriceSnapshotScheduler();
}
