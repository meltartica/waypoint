import { Hono } from "hono";
import { cors } from "hono/cors";
import { logger as honoLogger } from "hono/logger";
import { errorHandler } from "@waypoint/utils";
import { authRoutes } from "./routes/auth.js";
import { providerRoutes } from "./routes/providers.js";
import { accountRoutes } from "./routes/accounts.js";
import { chatRoutes } from "./routes/chat.js";
import { tokenRoutes } from "./routes/tokens.js";
import { settingsRoutes } from "./routes/settings.js";
import { compressRoutes } from "./routes/compress.js";
import { gatewayKeyRoutes } from "./routes/gateway-keys.js";

const app = new Hono();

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
app.get("/health", (c) =>
  c.json({ status: "ok", timestamp: new Date().toISOString() }),
);

// ─── Mount Routes ──────────────────────────────────────────────────
app.route("/auth", authRoutes);
app.route("/providers", providerRoutes);
app.route("/accounts", accountRoutes);
app.route("/v1", chatRoutes);
app.route("/v1", compressRoutes);
app.route("/tokens", tokenRoutes);
app.route("/settings", settingsRoutes);
app.route("/v1", gatewayKeyRoutes);

// ─── Error Handler ─────────────────────────────────────────────────
app.onError(errorHandler);

// ─── Start Server ──────────────────────────────────────────────────
const port = Number(process.env.PORT) || 3002;
console.log(`🚀 Waypoint API running on http://localhost:${port}`);

export default {
  port,
  fetch: app.fetch,
};
