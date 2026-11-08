import { Hono } from "hono";
import { cors } from "hono/cors";
import { logger as honoLogger } from "hono/logger";
import { errorHandler } from "@waypoint/utils";
import { authRoutes } from "./routes/auth.js";
import { providerRoutes } from "./routes/providers.js";
import { accountRoutes } from "./routes/accounts.js";
import { accountSelfRoutes } from "./routes/account.js";
import { quotaRoutes } from "./routes/quota.js";
import { modelAdminRoutes } from "./routes/models-admin.js";
import { oauthRoutes } from "./routes/oauth.js";
import { chatRoutes } from "./routes/chat.js";
import { tokenRoutes } from "./routes/tokens.js";
import { settingsRoutes } from "./routes/settings.js";
import { conversationRoutes } from "./routes/conversations.js";
import { personalizationRoutes } from "./routes/personalization.js";
import { memoryRoutes } from "./routes/memories.js";
import { quickAnswerRoutes } from "./routes/quick-answers.js";
import { knowledgeRoutes } from "./routes/knowledge.js";
import { skillRoutes } from "./routes/skills.js";
import { scheduledTaskRoutes } from "./routes/scheduled-tasks.js";
import { gatewayKeyRoutes } from "./routes/gateway-keys.js";
import { pricesRoutes } from "./routes/prices.js";
import { modelsRoutes } from "./routes/models.js";
import { anthropicRoutes } from "./routes/anthropic.js";
import { responsesRoutes } from "./routes/responses.js";
import { cacheRoutes } from "./routes/cache.js";
import { replayRoutes } from "./routes/replay.js";
import { billingRoutes } from "./routes/billing.js";
import { oidcRoutes } from "./routes/oidc.js";
import { tenantRoutes } from "./routes/tenants.js";
import { instanceSettingsRoutes } from "./routes/instance-settings.js";
import { legalAdminRoutes, legalRoutes } from "./routes/legal.js";
import { startCacheSweep, cacheCounters } from "./services/prompt-cache.js";
import { loadInstanceSettings, startSettingsRefresh } from "./services/instance-settings.js";
import { geminiRoutes } from "./routes/gemini.js";
import { ollamaRoutes } from "./routes/ollama.js";
import { mcpRoutes } from "./routes/mcp.js";
import { userRoutes } from "./routes/users-admin.js";
import { providerConfigRoutes } from "./routes/provider-config.js";
import { budgetRoutes, systemRoutes } from "./routes/budgets.js";
import { webhookRoutes } from "./routes/webhooks.js";
import { routingRoutes } from "./routes/routing.js";
import { auditRoutes } from "./routes/audit.js";
import { aliasRoutes } from "./routes/aliases.js";
import { authMiddleware } from "./middleware/auth.js";
import { requireConfigCaller } from "./middleware/protocol-auth.js";
import { ensureSystemRoles } from "./services/roles-seed.js";
import { startModelCatalogSync, catalogCacheSnapshot } from "./services/model-catalog.js";
import { startQuarantineSync } from "./services/account-health.js";
import { flushRequestLog, requestLogStats } from "./services/request-log.js";
import { webhookStats } from "./services/webhooks.js";
import { auditMutations, auditStats, flushAudit } from "./services/audit.js";
import { withAdmission, inFlightSnapshot, concurrencySnapshot } from "./services/gateway-limits.js";
import { rateLimitSnapshot } from "./services/gateway-rate-limit.js";
import { startBackgroundWork } from "./services/background-work.js";
import { processRole, runsBackgroundWork } from "./services/roles.js";
import { prisma } from "./services/prisma.js";
import pkg from "../package.json";

const app = new Hono();

const startTime = Date.now();

// ─── Global Middleware ─────────────────────────────────────────────
app.use("*", honoLogger());
app.use(
  "*",
  cors({
    origin: process.env.CORS_ORIGIN ?? "http://localhost:5173",
    allowMethods: ["GET", "POST", "PUT", "DELETE", "PATCH"],
    allowHeaders: ["Content-Type", "Authorization"],
  }),
);
/*
 * The audit guarantee, in front of every route.
 *
 * Placed here rather than on the individual routers so a NEW router cannot be
 * added without it: a handler that describes its own change sets `audited` and this
 * passes it by, and anything else mutating gets a coarse entry. Registering it per
 * router is exactly how one forgets.
 */
app.use("*", auditMutations());

// ─── Health ────────────────────────────────────────────────────────
/*
 * TWO endpoints, and the split is the whole point.
 *
 * Docker's healthcheck (every 15s) used to hit `/health`, which did three
 * expensive things per call: a `SELECT 1`, an INSERT, and a read of EVERY row
 * written in the last 90 days. On this instance that table held 31,898 rows
 * (4.4 MB) and was growing by 5,760 rows/day, so the 15s poll was both the
 * largest table in the database and a repeated full scan of it — on the same
 * connection pool that serves chat.
 *
 * `/healthz` is liveness: no database, no writes, no history. "Is this process
 * up" is the only question a container healthcheck can act on, and answering it
 * should not touch Postgres at all.
 *
 * `/health` keeps the 90-day history the dashboard shows, but it is a page an
 * operator opens rather than a poll, so: the sample insert is throttled, the
 * aggregate is done in SQL as one row per day (instead of loading 31,898 rows
 * into JS to collapse them to ~90 keys), and the same throttled write prunes the
 * rows that have aged out of the window so the table stops growing forever.
 */

/** How often a health sample is written, however often the page is opened. */
const HEALTH_SAMPLE_INTERVAL_MS = Number(process.env.HEALTH_SAMPLE_INTERVAL_MS ?? 300_000);

/** The dashboard's uptime history window, and therefore the retention limit. */
const HEALTH_HISTORY_DAYS = 90;

/** Liveness. Deliberately does not touch the database or write anything. */
app.get("/healthz", (c) => {
  const logs = requestLogStats();
  const load = inFlightSnapshot();
  const budgets = rateLimitSnapshot();
  return c.json({
    status: "ok",
    version: pkg.version,
    uptime: Math.floor((Date.now() - startTime) / 1000),
    /*
     * Counters only, never ids: this endpoint is unauthenticated and answers the
     * container's healthcheck, so naming an account here would leak the provider
     * lineup on a port an operator may well expose. The numbers are what make a
     * backed-up log queue or a saturated concurrency cap visible at a glance.
     */
    queuedLogs: logs.pending,
    droppedLogs: logs.dropped,
    inFlight: load.inFlight,
    maxInFlight: load.maxInFlight,
    rejectedInFlight: load.rejected,
    rejectedTooLarge: load.tooLarge,
    throttledRequests: budgets.throttled,
    rateLimitedKeys: budgets.trackedKeys,
    /** Gateway keys currently holding a per-key concurrency slot. */
    concurrentKeys: concurrencySnapshot().trackedKeys,
    /*
     * The prompt cache (T2-6), as in-process counters: this endpoint touches no
     * database, so the stored-entry COUNT is not available here and is served by
     * GET /cache instead. Hits and stores are what move as traffic arrives.
     *
     * Alert delivery. webhooksFailed climbing while webhooksDelivered stays
     * put means the alerting path itself is broken, which is otherwise invisible
     * from outside because deliveries are async and never fail a request.
     */
    cacheEntries: cacheCounters().stored, cacheHits: cacheCounters().exact, webhooksPending: webhookStats().pending,
    webhooksDelivered: webhookStats().delivered,
    webhooksFailed: webhookStats().failed,
    webhooksThrottled: webhookStats().throttled,
    /*
     * Cache state, as counters rather than contents. `catalogRemote` is the one
     * that matters with more than one replica: if it stays 0 while writes are
     * being made elsewhere, the Redis broadcast is not reaching this process, and
     * the catalog is only refreshing on its TTL.
     */
    catalogCached: catalogCacheSnapshot().cached,
    catalogLocal: catalogCacheSnapshot().localInvalidations,
    catalogRemote: catalogCacheSnapshot().remoteInvalidations,
    /*
     * Which replica answered. Docker sets HOSTNAME to the container id, so this
     * is the only way to tell from outside whether a scaled `api` service is
     * actually being load balanced, or whether every request is landing on the
     * one replica nginx resolved first. Never an address or an account.
     */
    replica: process.env.HOSTNAME ?? null,
  });
});

/** Status plus 90-day history, for the dashboard. */
app.get("/health", async (c) => {
  let db = "ok";
  try {
    await prisma.$queryRaw`SELECT 1`;
  } catch {
    db = "down";
  }

  const cutoff = new Date(Date.now() - HEALTH_HISTORY_DAYS * 86400000);

  /*
   * Sample, throttled and pruned.
   *
   * The throttle is what turns "one row every 15 seconds because a container
   * asked" into "one row every five minutes because we decided to keep a
   * history". The prune rides along with it so retention needs no second timer
   * and cannot drift out of sync with the window being displayed.
   */
  try {
    const last = await prisma.healthCheck.findFirst({
      orderBy: { createdAt: "desc" },
      select: { createdAt: true },
    });
    const due = !last || Date.now() - last.createdAt.getTime() >= HEALTH_SAMPLE_INTERVAL_MS;
    if (due) {
      await prisma.healthCheck.create({ data: { apiStatus: "ok", dbStatus: db } });
      await prisma.healthCheck.deleteMany({ where: { createdAt: { lt: cutoff } } });
    }
  } catch {
    // A DB write failing means the database is down; still answer.
    db = "down";
  }

  /*
   * Aggregate in SQL, one row per day.
   *
   * The last status of each day wins, which is what the previous in-JS loop did
   * (ascending scan, later rows overwrite earlier ones). `array_agg ... ORDER BY
   * created_at DESC` picks it in the database, so ~90 rows cross the wire instead
   * of ~32,000.
   */
  let daily: { day: Date; api_status: string; db_status: string }[] = [];
  try {
    daily = await prisma.$queryRaw<{ day: Date; api_status: string; db_status: string }[]>`
      SELECT date_trunc('day', created_at) AS day,
             (array_agg(api_status ORDER BY created_at DESC))[1] AS api_status,
             (array_agg(db_status  ORDER BY created_at DESC))[1] AS db_status
      FROM health_checks
      WHERE created_at >= ${cutoff}
      GROUP BY 1
      ORDER BY 1
    `;
  } catch {
    db = "down";
  }

  const dayKey = (d: Date) => d.toISOString().slice(0, 10);
  const apiByDay = new Map<string, string>();
  const dbByDay = new Map<string, string>();
  for (const row of daily) {
    apiByDay.set(dayKey(new Date(row.day)), row.api_status);
    dbByDay.set(dayKey(new Date(row.day)), row.db_status);
  }

  const days: string[] = [];
  for (let i = HEALTH_HISTORY_DAYS - 1; i >= 0; i--) {
    days.push(dayKey(new Date(Date.now() - i * 86400000)));
  }

  const pick = (m: Map<string, string>) =>
    days.map((d) => m.get(d) ?? "unknown");

  const status = db === "ok" ? "ok" : "degraded";
  const uptimeSeconds = Math.floor((Date.now() - startTime) / 1000);

  return c.json({
    status,
    version: pkg.version,
    uptime: uptimeSeconds,
    timestamp: new Date().toISOString(),
    services: {
      api: { status: "ok", history: pick(apiByDay) },
      database: { status: db, history: pick(dbByDay) },
    },
  });
});

// ─── Mount Routes ──────────────────────────────────────────────────
app.route("/auth", authRoutes);
app.route("/providers", providerRoutes);
app.route("/accounts", accountRoutes);
/*
 * The caller's OWN account (profile, password, 2FA, sessions). Distinct from
 * `/accounts`, which is the provider-credential pool - the near-identical name is
 * unfortunate but both are established, so the import is aliased to `accountSelfRoutes`
 * to make a mix-up fail to compile rather than silently mount the wrong router.
 *
 * Mounted at a path nginx already proxies (`/api/account` -> `/account`), so no
 * container change is needed. It is not a top-level page-prefix collision: the SPA
 * route is `/account` on the WEB origin, and this is an API path.
 */
app.route("/account", accountSelfRoutes);
app.route("/quota", quotaRoutes);
app.route("/models", modelAdminRoutes);
app.route("/oauth", oauthRoutes);
app.route("/v1", chatRoutes);
app.route("/v1", modelsRoutes);
app.route("/v1", anthropicRoutes);
app.route("/v1", responsesRoutes);
// The prompt cache (T2-6): what the gateway answered itself, and what that saved.
app.route("/cache", cacheRoutes);
// Request replay (T3-1): re-run a logged request, optionally against another model.
app.route("/requests", replayRoutes);
// Usage export and the monthly statement (T3-2).
app.route("/tokens", billingRoutes);
// SSO via OpenID Connect (T3-4). Under /auth so the nginx /api/ prefix reaches it.
app.route("/auth", oidcRoutes);
// Tenants: named account pools (T3-4b).
app.route("/tenants", tenantRoutes);
// Instance settings: the operational knobs, read from the database (see instance-settings.ts).
app.route("/settings/instance", instanceSettingsRoutes);
// The legal documents the login page links to, and the sentence that links them. Mounted
// before `/settings` so the more specific prefix wins, and the public read is a SEPARATE
// mount because it must not inherit that router's auth middleware.
app.route("/settings/legal", legalAdminRoutes);
app.route("/legal", legalRoutes);
app.route("/v1beta", geminiRoutes);
app.route("/api", ollamaRoutes);
app.route("/mcp", mcpRoutes);
app.route("/tokens", tokenRoutes);
app.route("/settings", settingsRoutes);
app.route("/conversations", conversationRoutes);
app.route("/personalization", personalizationRoutes);
app.route("/memories", memoryRoutes);
app.route("/quick-answers", quickAnswerRoutes);
app.route("/knowledge", knowledgeRoutes);
app.route("/skills", skillRoutes);
app.route("/scheduled-tasks", scheduledTaskRoutes);
app.route("/prices", pricesRoutes);
app.route("/v1", gatewayKeyRoutes);

/*
 * Provider overrides (`ProviderConfig`), reachable two ways with one
 * implementation: the dashboard's JWT and a gateway key that carries
 * `configManage`. Mounted at `/config` for the dashboard (axios prefixes `/api`,
 * which nginx strips) and at `/v1/config` for key-authenticated clients.
 */
app.route("/config", providerConfigRoutes(authMiddleware));
app.route("/v1/config", providerConfigRoutes(requireConfigCaller("openai")));
// Spend caps: the caller's own scopes, and the instance-wide one.
app.route("/budgets", budgetRoutes);
app.route("/system", systemRoutes);
// Outbound alerts (T1-2).
app.route("/webhooks", webhookRoutes);
// Routing strategy and retry budget (T1-3), on the same mount as the budget.
app.route("/system", routingRoutes);
// The audit trail (T1-5), read-only by design.
app.route("/audit", auditRoutes);
// Model aliases (T2-2), on the same mount as the other instance settings.
app.route("/system", aliasRoutes);
// User administration (roles) — admin only, enforced inside the router.
app.route("/users", userRoutes);

// ─── Error Handler ─────────────────────────────────────────────────
app.onError(errorHandler);

// ─── Start Server ──────────────────────────────────────────────────
const port = Number(process.env.PORT) || 3002;

// Before serving: a fresh database has no roles, and first-run setup connects
// the registrant to `admin`. Best-effort so a transient DB blip does not stop
// the process from starting — the next boot retries.
void ensureSystemRoles()
  .then(() => console.log("🔐 Built-in roles present"))
  .catch((err) => console.error("Could not seed built-in roles:", err?.message ?? err));

/*
 * ── Per-replica loops ──────────────────────────────────────────────
 *
 * These stay in whatever process serves HTTP, and they must, because each one is
 * about THIS replica's own state:
 *
 *   - the catalog cache is per-process, so a write served by replica A has to be
 *     announced to B or B keeps serving a stale listing until its TTL expires;
 *   - the account-quarantine set is per-process for the same reason, and telling
 *     the others is what stops every replica paying to rediscover a dead account;
 *   - the prompt cache lives in this process's memory, so only this process can
 *     sweep it.
 *
 * The loops that act on the world instead of on this process's caches - due tasks,
 * the price snapshot, session cleanup, credential warnings, the SSO sweep - are in
 * `services/background-work.ts` and are started once, after the settings snapshot
 * below, so that they are not multiplied by the replica count.
 */
startModelCatalogSync();
// Share account benches between replicas, so one replica proving an account dead
// stops the others paying for it too.
startQuarantineSync();
// Expired cache entries are dead weight; swept on a timer rather than on every read.
startCacheSweep();
/*
 * Load the settings snapshot BEFORE the workers start, so a schedule or a sweep cannot
 * read a default where an operator has set something else. It also refreshes on a timer,
 * which is what covers a row changed by another replica or by hand.
 */
void loadInstanceSettings();
startSettingsRefresh();

/*
 * ── The once-only timers ───────────────────────────────────────────
 *
 * `WAYPOINT_ROLE=api` means "somebody else owns these", and the worker service does.
 * Unset or `all` runs them here, which is what `bun run dev` and every
 * single-container install get, so the default never silently removes the task
 * scheduler. See `services/roles.ts`.
 *
 * This sits AFTER the settings load on purpose: the price interval and the schedule
 * wording are both read from that snapshot, and a timer started first would compute
 * their defaults instead of the operator's values.
 */
const role = processRole();
if (runsBackgroundWork(role)) {
  startBackgroundWork();
} else {
  console.log(
    `Background work is not started in this process (WAYPOINT_ROLE=${role}). ` +
      "Scheduled tasks, the price snapshot and the sweeps are the worker's job.",
  );
}

/*
 * Drain the request-log queue before exiting.
 *
 * Request rows are written in the background (see services/request-log.ts), so
 * without this every restart silently loses whatever was queued — a redeploy
 * would clip the tail off the request log each time. The deadline matters as much
 * as the flush: a container that refuses to stop is worse than a lost row, so
 * this gives up and exits rather than hanging the restart.
 */
let shuttingDown = false;
for (const signal of ["SIGTERM", "SIGINT"] as const) {
  process.on(signal, () => {
    if (shuttingDown) return;
    shuttingDown = true;
    void flushRequestLog(5000).finally(() => {
      const stats = requestLogStats();
      if (stats.dropped > 0) {
        console.warn(`Request log dropped ${stats.dropped} row(s) while this process ran.`);
      }
      // The audit queue is flushed after the request log: a lost audit row is the
      // change that happened and left no trace, which is the one thing this feature
      // exists to prevent.
      void flushAudit().finally(() => {
        const audit = auditStats();
        if (audit.pending > 0 || audit.dropped > 0) {
          console.warn(`Audit log dropped ${audit.dropped} row(s), ${audit.pending} still queued.`);
        }
        process.exit(0);
      });
    });
  });
}

console.log(`🚀 Waypoint API running on http://localhost:${port}`);

export default {
  port,
  /**
   * Admission control wraps the application rather than sitting inside it.
   *
   * The concurrency slot has to be held until the response STREAM finishes, which
   * means replacing the response body - and that is only possible out here. A
   * middleware returning a new `Response` does not work: Hono's `Context.res`
   * setter re-wraps it, and in Bun the second wrapper lands on a locked stream, so
   * every request would answer `Body already used`. See `gateway-limits.ts`.
   *
   * `withAdmission` is a no-op for anything that does not generate, including
   * `/healthz` and the whole dashboard.
   */
  fetch: (request: Request, server: unknown) =>
    // `app.fetch` may return a Response synchronously; `withAdmission` only needs
    // a thenable, so it is normalized here rather than there. The request is taken
    // from the callback because the size guard may have rebound a body it had to
    // read to measure.
    withAdmission(request, (admitted) =>
      Promise.resolve(app.fetch(admitted, server as never)),
    ),
  /**
   * Bun's default idle timeout is 10s. Streaming responses can sit silent far
   * longer than that while a reasoning model works before emitting its first
   * token (observed TTFT of 11-21s), so the connection must not be reaped for
   * being "idle" mid-request. 255s is Bun's maximum.
   */
  idleTimeout: 255,
};
