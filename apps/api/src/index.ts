import { Hono } from "hono";
import { cors } from "hono/cors";
import { logger as honoLogger } from "hono/logger";
import { errorHandler } from "@waypoint/utils";
import { authRoutes } from "./routes/auth.js";
import { providerRoutes } from "./routes/providers.js";
import { accountRoutes } from "./routes/accounts.js";
import { quotaRoutes } from "./routes/quota.js";
import { modelAdminRoutes } from "./routes/models-admin.js";
import { oauthRoutes } from "./routes/oauth.js";
import { chatRoutes } from "./routes/chat.js";
import { tokenRoutes } from "./routes/tokens.js";
import { settingsRoutes } from "./routes/settings.js";
import { conversationRoutes } from "./routes/conversations.js";
import { gatewayKeyRoutes } from "./routes/gateway-keys.js";
import { pricesRoutes } from "./routes/prices.js";
import { modelsRoutes } from "./routes/models.js";
import { anthropicRoutes } from "./routes/anthropic.js";
import { responsesRoutes } from "./routes/responses.js";
import { geminiRoutes } from "./routes/gemini.js";
import { ollamaRoutes } from "./routes/ollama.js";
import { mcpRoutes } from "./routes/mcp.js";
import { userRoutes } from "./routes/users-admin.js";
import { ensureSystemRoles } from "./services/roles-seed.js";
import { startPriceSnapshotScheduler } from "./services/prices-scheduler.js";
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

// ─── Health Check ──────────────────────────────────────────────────
// GET /health — JSON service status with 90-day uptime history
app.get("/health", async (c) => {
  let db = "ok";
  try {
    await prisma.$queryRaw`SELECT 1`;
  } catch {
    db = "down";
  }

  // Record this check
  try {
    await prisma.healthCheck.create({
      data: { apiStatus: "ok", dbStatus: db },
    });
  } catch {
    // DB write failing means db is down; still respond
    db = "down";
  }

  // Aggregate last 90 days into one status per day (per service)
  const cutoff = new Date(Date.now() - 90 * 86400000);
  const checks = await prisma.healthCheck.findMany({
    where: { createdAt: { gte: cutoff } },
    orderBy: { createdAt: "asc" },
    select: { createdAt: true, apiStatus: true, dbStatus: true },
  });

  const dayKey = (d: Date) => d.toISOString().slice(0, 10);
  const apiByDay = new Map<string, string>();
  const dbByDay = new Map<string, string>();
  for (const check of checks) {
    apiByDay.set(dayKey(check.createdAt), check.apiStatus);
    dbByDay.set(dayKey(check.createdAt), check.dbStatus);
  }

  const days: string[] = [];
  for (let i = 89; i >= 0; i--) {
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
app.route("/quota", quotaRoutes);
app.route("/models", modelAdminRoutes);
app.route("/oauth", oauthRoutes);
app.route("/v1", chatRoutes);
app.route("/v1", modelsRoutes);
app.route("/v1", anthropicRoutes);
app.route("/v1", responsesRoutes);
app.route("/v1beta", geminiRoutes);
app.route("/api", ollamaRoutes);
app.route("/mcp", mcpRoutes);
app.route("/tokens", tokenRoutes);
app.route("/settings", settingsRoutes);
app.route("/conversations", conversationRoutes);
app.route("/prices", pricesRoutes);
app.route("/v1", gatewayKeyRoutes);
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
 * The models.dev snapshot is what lets a model be named, priced and routed, and
 * nothing else refreshes it. `buildModelCatalog` ignores a model with no price
 * row, so a snapshot that predates an upstream addition makes that model
 * invisible and unroutable — which is how `gpt-6-luna` and `space-bunny-free`
 * came to be reported as "no catalog entry for this provider".
 *
 * Runs a check now (a fresh database has no rows at all) and then on a timer,
 * because a container can run for weeks without restarting. Configure with
 * PRICES_SYNC_INTERVAL_HOURS; `0` disables it.
 */
startPriceSnapshotScheduler();

console.log(`🚀 Waypoint API running on http://localhost:${port}`);

export default {
  port,
  fetch: app.fetch,
  /**
   * Bun's default idle timeout is 10s. Streaming responses can sit silent far
   * longer than that while a reasoning model works before emitting its first
   * token (observed TTFT of 11-21s), so the connection must not be reaped for
   * being "idle" mid-request. 255s is Bun's maximum.
   */
  idleTimeout: 255,
};
