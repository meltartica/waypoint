/**
 * The status page's route rename, standalone document/container, legend colors
 * and Inference API health service.
 *
 * These are source contracts across files `tsc` never relates to one another:
 * an nginx config, compose service, HTML entry, React page, API sampler and
 * migration. Each assertion names the silent failure it prevents.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";

const read = (path: string) => readFileSync(path, "utf8");

describe("console status route", () => {
  test("mounts the Health page at /status and redirects old /health bookmarks", () => {
    const app = read("apps/web/src/console-app.tsx");
    expect(app).toContain('const Health = lazy(() => import("./pages/Health"));');
    expect(app).toContain('path="/status" element={page(<Health />)}');
    expect(app).toContain('path="/health" element={<Navigate to="/status" replace />}');
    // The old direct route must not linger as a second live address.
    expect(app).not.toContain('path="/health" element={page(<Health />)}');
  });
});

describe("standalone status document and container", () => {
  test("status.html mounts only its own entry and the entry only the Health page", () => {
    const html = read("apps/web/status.html");
    const entry = read("apps/web/src/status.tsx");
    expect(html).toContain('src="/src/status.tsx"');
    expect(html).not.toContain("console.tsx");
    expect(html).not.toContain("chat.tsx");
    expect(html).not.toContain("/origins.js");
    expect(entry).toContain('import Health from "./pages/Health"');
    expect(entry).toContain('import "./index.css"');
    expect(entry).toContain("<Health />");
    // No console shell, router, redux/auth boot or chat bundle in the status entry.
    expect(entry).not.toContain("console-app");
    expect(entry).not.toContain("chat-app");
    expect(entry).not.toContain("boot");
    expect(entry).not.toContain("react-router");
    expect(entry).not.toContain('from "@/store"');
    expect(entry).not.toContain('from "./store"');
  });

  test("status.conf serves status.html at / with its own API proxy", () => {
    const conf = read("apps/web/nginx/status.conf");
    expect(conf).toContain("root /usr/share/nginx/html;");
    expect(conf).toContain("index status.html;");
    expect(conf).toContain("try_files $uri $uri/ /status.html;");
    expect(conf).toContain("include /etc/nginx/waypoint/proxies.conf;");
    expect(conf).toContain('add_header Cache-Control "no-store" always;');
    expect(conf).not.toContain("/index.html");
    expect(conf).not.toContain("/chat.html");
    // The page itself fetches the API health payload through this origin's proxy.
    expect(read("apps/web/src/pages/Health.tsx")).toContain('fetch("/api/health")');
  });

  test("compose runs status as its own container, with no dependency on console or chat", () => {
    const compose = read("docker-compose.yml");
    const start = compose.indexOf("\n  status:");
    expect(start).toBeGreaterThan(-1);
    const end = compose.indexOf("\n  # ── Python sandbox", start);
    const block = compose.slice(start, end === -1 ? undefined : end);
    expect(block).toContain("dockerfile: apps/web/Dockerfile");
    expect(block).toContain(
      'command: ["nginx", "-c", "/etc/nginx/waypoint/status.conf", "-g", "daemon off;"]',
    );
    expect(block).toContain('"3200:443"');
    expect(block).toContain('"3200:443/udp"');
    expect(block).toContain("CONSOLE_ORIGIN: ${CONSOLE_ORIGIN:-https://localhost:3000}");
    expect(block).toContain("CHAT_ORIGIN: ${CHAT_ORIGIN:-https://localhost:3100}");
    expect(block).toContain('test: ["CMD", "wget", "-q", "--spider", "http://127.0.0.1/"]');
    // Nothing here may require the console container: staying up when console is
    // down is the reason this document exists.
    expect(block).not.toContain("depends_on");
  });
});

describe("status legend and Inference API card", () => {
  const health = read("apps/web/src/pages/Health.tsx");

  test("bottom legend names every status state and uses the history bar palette", () => {
    for (const label of ["No data", "Outage", "Degraded", "Operational"]) {
      expect(health).toContain(`label: "${label}"`);
    }
    expect(health).toContain('aria-label="Status legend"');
    // One palette function drives both the legend and the history bars.
    expect(health).toContain("statusColor(item.status)");
    expect(health).toContain("statusColor(s)");
    expect(health).toContain("const visibleHistory = isMobile ? history.slice(-30) : history");
    expect(health).toContain("uptimePercent(visibleHistory)");
    expect(health).toContain('isMobile ? "30 days ago" : "90 days ago"');
    expect(health).not.toContain("Recent requests");
    expect(health).toMatch(/case "ok":\s*return "bg-emerald-500"/);
    expect(health).toMatch(/case "degraded":\s*return "bg-emerald-700"/);
    expect(health).toMatch(/case "down":\s*return "bg-red-500"/);
    expect(health).toContain('return "bg-muted-foreground/40"');
    // Status badges use the same colors at badge tint strength.
    expect(health).toContain("bg-emerald-500/15 text-emerald-500");
    expect(health).toContain("bg-emerald-700/15 text-emerald-700");
    expect(health).toContain("bg-red-500/15 text-red-500");
    expect(health).toContain("bg-muted-foreground/15 text-muted-foreground");
  });

  test("adds an Inference API card with its own status and history", () => {
    expect(health).toContain('inference: { status: string; history: string[] }');
    expect(health).toContain('name: "Inference API"');
    expect(health).toContain(
      'description: "OpenAI-compatible inference endpoints (/v1, /v1beta) served by the gateway."',
    );
    expect(health).toContain(
      "status: data.services.inference.status, history: data.services.inference.history",
    );
    expect(health).toContain('"api", "inference", "database", "console", "chat"');
  });
});

describe("inference health sampling and storage", () => {
  test("API probes /v1/models on its own listener and returns a 90-day history", () => {
    const api = read("apps/api/src/routes/health.ts");
    expect(api).toContain("process.env.INFERENCE_ORIGIN");
    expect(api).toContain("${INFERENCE_ORIGIN}/v1/models");
    expect(api).toContain('body?.object === "list" && Array.isArray(body.data) ? "ok" : "down"');
    expect(api).toContain("inferenceStatus: true");
    expect(api).toContain("inferenceStatus: inference");
    expect(api).toContain('(array_agg(inference_status ORDER BY created_at DESC))[1] AS inference_status');
    expect(api).toContain(
      "inference: { status: inference, history: pick(history?.inference ?? empty) }",
    );
    // The failed-write path keeps the new column honest too.
    expect(api).toContain(
      'return { pages: UNKNOWN_PAGES, inference: "unknown", outcome: "unknown", writeFailed: true };',
    );
    // Existing console/chat/API/database behavior stays in the payload.
    for (const key of ["api:", "database:", "console:", "chat:"]) {
      expect(api).toContain(key);
    }
  });

  test("schema and additive migration store inference_status with an unknown default", () => {
    const schema = read("prisma/schema.prisma");
    expect(schema).toContain('inferenceStatus String @default("unknown") @map("inference_status")');
    const migration = read("crates/wp-db/migrations/0006_health_inference.sql");
    expect(migration).toContain(
      'ALTER TABLE "health_checks" ADD COLUMN IF NOT EXISTS "inference_status" TEXT NOT NULL DEFAULT \'unknown\';',
    );
    expect(migration).not.toContain("DROP ");
    expect(migration).not.toContain("DELETE ");
  });
});
