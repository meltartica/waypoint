import { prisma } from "./prisma.js";
import { syncPrices } from "./pricing.js";
import { invalidateModelCatalog } from "./model-catalog.js";
import { settingNumber } from "./instance-settings.js";
import { withLease } from "./lease.js";

/**
 * Keeps the models.dev price snapshot from going stale.
 *
 * Prices are not cosmetic: `buildModelCatalog` can only name and route a model
 * that has a `ModelPrice` row, so a snapshot that predates an upstream addition
 * makes that model **invisible and unroutable**. Nothing else in the system
 * refreshes it, and a model added upstream with no local row is indistinguishable
 * from a model that does not exist — which is exactly how `gpt-6-luna` and
 * `space-bunny-free` came to be reported as "no catalog entry for this provider"
 * while models.dev listed both.
 *
 * Two triggers, deliberately:
 *   - **on boot**, so a fresh database (which has no price rows at all, and
 *     therefore an empty routable catalog) populates itself, and so a restart
 *     picks up anything added while the container was down;
 *   - **on a timer**, because a container can run for weeks and the boot check
 *     alone would never fire again.
 *
 * Both are best-effort: a failure logs and waits for the next tick rather than
 * taking down a server that is otherwise healthy.
 */

/** How stale the snapshot may get before a refresh, in hours. `0` disables. */
const DEFAULT_INTERVAL_HOURS = 24;

function parseIntervalHours(raw: string | undefined): number {
  if (raw === undefined || raw.trim() === "") return DEFAULT_INTERVAL_HOURS;
  const parsed = Number(raw);
  // A malformed or negative value must not silently disable the refresh — that
  // would reintroduce the staleness this exists to prevent. Fall back instead.
  if (!Number.isFinite(parsed) || parsed < 0) {
    console.warn(
      `[prices] PRICES_SYNC_INTERVAL_HOURS=${JSON.stringify(raw)} is not a valid number of hours; ` +
        `using ${DEFAULT_INTERVAL_HOURS}h. Set 0 to disable the refresh deliberately.`,
    );
    return DEFAULT_INTERVAL_HOURS;
  }
  return parsed;
}

/*
 * Read per use, not at import: the interval is a setting now, and the environment variable
 * only seeds its default (see `instance-settings.ts`). The parse-and-warn path still guards
 * the env seed, so an install configured that way keeps its validation.
 */
const intervalHours = () =>
  settingNumber("prices.syncIntervalHours", parseIntervalHours(process.env.PRICES_SYNC_INTERVAL_HOURS));
const intervalMs = () => intervalHours() * 60 * 60 * 1000;

/**
 * How often the *staleness check* runs, independent of the refresh threshold.
 *
 * The check is one `MAX(syncedAt)` query, so polling it often is cheap, but
 * there is no reason to poll every minute in production. Capped at 30 minutes so
 * a short configured interval still takes effect promptly — which also makes the
 * behaviour testable with a small interval instead of waiting a day.
 */
/*
 * A getter for the same reason: an import-time value would be computed before the
 * settings snapshot is loaded and would therefore always be the default.
 */
const checkEveryMs = () => Math.min(intervalMs(), 30 * 60 * 1000);

/** Guards against overlapping runs: a slow sync must not stack on the next tick. */
let running = false;
let timer: ReturnType<typeof setInterval> | null = null;

/**
 * How long the shared lease is held. A refresh is a handful of models.dev calls
 * and one big upsert; 15 minutes is far longer than that, and `withLease` renews
 * while it runs, so the number only has to survive a holder that died.
 */
const LEASE_TTL_MS = 15 * 60_000;

export interface SnapshotStatus {
  /** Newest `syncedAt` across all price rows; null when the table is empty. */
  syncedAt: Date | null;
  entries: number;
  ageHours: number | null;
  stale: boolean;
}

/** Reads the snapshot's age without mutating anything. */
export async function priceSnapshotStatus(): Promise<SnapshotStatus> {
  const aggregate = await prisma.modelPrice.aggregate({
    _max: { syncedAt: true },
    _count: true,
  });
  const syncedAt = aggregate._max.syncedAt ?? null;
  const ageHours = syncedAt ? (Date.now() - syncedAt.getTime()) / 3_600_000 : null;
  return {
    syncedAt,
    entries: aggregate._count,
    ageHours,
    // No rows at all counts as stale: a fresh database must populate itself, or
    // nothing is routable.
    stale: ageHours === null || ageHours >= intervalHours(),
  };
}

/**
 * Refreshes the snapshot if it has aged past the threshold. Safe to call
 * concurrently — a second call while one is in flight returns immediately.
 */
export async function refreshPricesIfStale(): Promise<{
  refreshed: boolean;
  reason: string;
}> {
  if (intervalHours() === 0) {
    return { refreshed: false, reason: "disabled (PRICES_SYNC_INTERVAL_HOURS=0)" };
  }
  if (running) {
    return { refreshed: false, reason: "a refresh is already running" };
  }

  const status = await priceSnapshotStatus();
  if (!status.stale) {
    return {
      refreshed: false,
      reason: `snapshot is ${status.ageHours?.toFixed(1)}h old (threshold ${intervalHours()}h)`,
    };
  }

  running = true;
  const started = Date.now();
  /** Captured before the refresh overwrites `syncedAt`. */
  const previousAge =
    status.ageHours === null ? "no snapshot existed" : `age was ${status.ageHours.toFixed(1)}h`;
  try {
    const report = await syncPrices();
    // The refresh rewrites the names and limits the cached listing is built from.
    invalidateModelCatalog();
    console.info(
      `[prices] snapshot refreshed in ${Date.now() - started}ms — ` +
        `${report.upserted} rows upserted, ${report.skippedUnpriced} skipped without cost`,
    );
    return { refreshed: true, reason: previousAge };
  } catch (err: any) {
    // Never throw: the caller is a timer on a live server.
    console.error(`[prices] snapshot refresh failed: ${err?.message ?? err}`);
    return { refreshed: false, reason: `failed: ${err?.message ?? err}` };
  } finally {
    running = false;
  }
}

/** Human-readable cadence; a sub-minute interval would otherwise log "every 0m". */
function formatCadence(ms: number): string {
  if (ms < 60_000) return `${Math.round(ms / 1000)}s`;
  return `${Math.round(ms / 60_000)}m`;
}

/**
 * Starts the boot check and the periodic check. Call once, from the entrypoint.
 *
 * Returns immediately — the boot refresh runs in the background so a slow or
 * unreachable models.dev cannot delay the server becoming ready. Until it
 * finishes, a request that needs the catalog sees an empty one, which is the
 * same state a fresh install was already in.
 */
export function startPriceSnapshotScheduler(): void {
  if (intervalHours() === 0) {
    console.info("[prices] automatic snapshot refresh disabled (PRICES_SYNC_INTERVAL_HOURS=0)");
    return;
  }

  console.info(
    `[prices] snapshot refresh: refresh when older than ${intervalHours()}h, ` +
      `checking every ${formatCadence(checkEveryMs())}`,
  );

  // Both triggers take a shared lease first. The in-process `running` flag above
  // only stops this replica overlapping itself; two workers, or an old and a new
  // one during a restart, would each fetch models.dev and each upsert the whole
  // snapshot. The loser skips the tick and tries again on its own cadence.
  const guarded = (report: boolean) =>
    withLease("prices-snapshot", LEASE_TTL_MS, async () => {
      const result = await refreshPricesIfStale();
      if (report) {
        console.info(
          `[prices] boot check: ${result.refreshed ? "refreshed" : "no refresh"} — ${result.reason}`,
        );
      }
    });

  // Boot check.
  void guarded(true).catch((err) =>
    console.error("[prices] boot check failed:", err?.message ?? err),
  );

  timer = setInterval(() => {
    void guarded(false).catch((err) =>
      console.error("[prices] scheduled refresh failed:", err?.message ?? err),
    );
  }, checkEveryMs());
  // Do not hold the process open purely for this timer.
  timer.unref?.();
}

/** Stops the timer. Exported for tests and orderly shutdown. */
export function stopPriceSnapshotScheduler(): void {
  if (timer) {
    clearInterval(timer);
    timer = null;
  }
}
