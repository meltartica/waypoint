/**
 * GET /health, the public status page's data.
 *
 * This lived in `index.ts` and pushed that file from 439 to 509 non-blank lines,
 * which the module budget refuses (allowlisted debt may only shrink). The split is
 * the right one anyway: this route is a read-only report with its own throttle and
 * its own retention rule, and none of it belongs in the app's wiring.
 *
 * Invariants it protects:
 * - The sample INSERT is throttled, and the same write prunes the rows that have
 *   aged out of the display window. An unthrottled poll made `health_checks` the
 *   largest table in the database and re-scanned all of it on every container
 *   healthcheck.
 * - The aggregate is one row per day in SQL, never a JS scan of the window.
 * - A page that cannot be probed is `unknown`, never `down`: an unset
 *   `WEB_ORIGIN` says nothing about whether chat works.
 */
import { Hono } from "hono";
import { prisma } from "../services/prisma.js";
import { recentOutcomeStatus } from "../services/status-monitor.js";
import pkg from "../../package.json";

/** How often a health sample is written, however often the page is opened. */
const HEALTH_SAMPLE_INTERVAL_MS = Number(process.env.HEALTH_SAMPLE_INTERVAL_MS ?? 60_000);

/** The dashboard's uptime history window, and therefore the retention limit. */
const HEALTH_HISTORY_DAYS = 90;

/**
 * Where the pages are served from, as seen by the API container.
 *
 * Two containers, two origins: `console` (the nginx service on :3000) and
 * `chat` (:3100). Each is probed through its own service name. Set `WEB_ORIGIN`
 * / `CHAT_WEB_ORIGIN` when the API and the site are not in the same stack; the
 * defaults match this compose file so the probes work out of the box.
 *
 * The port is **80**, not the host-side publication (3000 / 3100). Inside the
 * network nginx listens on 80, so a probe against `console:3000` is refused and
 * every sample records that page as `unknown`.
 */
const WEB_ORIGIN = process.env.WEB_ORIGIN ?? "http://console:80";
const CHAT_WEB_ORIGIN = process.env.CHAT_WEB_ORIGIN ?? "http://chat:80";

/**
 * The gateway's own inference surface, on the API's internal listener.
 *
 * The probe goes straight to the API container rather than through nginx, so it
 * checks the `/v1/models` handler and its JSON without depending on the console
 * container or the public edge. `PORT` is the API's configured listener port.
 */
const INFERENCE_ORIGIN = (
  process.env.INFERENCE_ORIGIN ?? `http://127.0.0.1:${Number(process.env.PORT) || 3002}`
).replace(/\/+$/, "");

/**
 * The two page documents, each with its own origin and a marker only it carries.
 *
 * They used to share one origin (chat was a path on the console edge). Since the
 * split they are two processes on two origins, and a probe that still addressed
 * one origin would report the other document's answer as healthy - the exact
 * false green this column exists to catch.
 */
const PAGES = [
  // Each shell answers at the ROOT of its own origin. The path is "/" for both, and
  // the marker is what tells them apart - which is why it is not optional.
  { key: "console", origin: WEB_ORIGIN, path: "/", marker: "<title>Waypoint</title>" },
  { key: "chat", origin: CHAT_WEB_ORIGIN, path: "/", marker: "<title>Waypoint Chat</title>" },
] as const;

type PageStatus = Record<(typeof PAGES)[number]["key"], string>;

const UNKNOWN_PAGES: PageStatus = { console: "unknown", chat: "unknown" };

/**
 * One page document, probed with its own title as the marker.
 *
 * Status alone cannot answer this. A 200 says something answered at that path;
 * only the marker says WHICH document did. That is how a container answering
 * with the wrong file - an old image, a swapped `root`, a proxy pointed at the
 * other service - reports as healthy in a plain "did the request succeed" check,
 * which is the one case this column exists to catch. The title is the document's
 * own name and survives a build (`<title>` is not hashed).
 *
 * A probe that never got an answer is `unknown`, not `down`: an unset
 * `WEB_ORIGIN` or a DNS failure inside the container says nothing about the page.
 */
async function probePage(origin: string, pathname: string, marker: string): Promise<string> {
  try {
    const res = await fetch(`${origin}${pathname}`, {
      signal: AbortSignal.timeout(4000),
      headers: { accept: "text/html" },
    });
    if (!res.ok) return "down";
    return (await res.text()).includes(marker) ? "ok" : "down";
  } catch {
    return "unknown";
  }
}

async function pingDatabase(): Promise<string> {
  try {
    await prisma.$queryRaw`SELECT 1`;
    return "ok";
  } catch {
    return "down";
  }
}

/**
 * Probe the OpenAI-compatible `/v1/models` listing on the API itself.
 *
 * A 200 with the expected `list` envelope means the inference surface is
 * answering; a non-200 or the wrong body is `down`, and a refused connection is
 * `unknown` for the same reason a page probe is when nginx cannot be reached.
 */
async function probeInference(): Promise<string> {
  try {
    const res = await fetch(`${INFERENCE_ORIGIN}/v1/models`, {
      signal: AbortSignal.timeout(4000),
      headers: { accept: "application/json" },
    });
    if (!res.ok) return "down";
    const body = (await res.json()) as { object?: unknown; data?: unknown };
    return body?.object === "list" && Array.isArray(body.data) ? "ok" : "down";
  } catch {
    return "unknown";
  }
}

/**
 * Write a sample when one is due, and report the pages.
 *
 * The throttle is what turns "one row every 15 seconds because a container asked"
 * into "one row every five minutes because we decided to keep a history". The
 * page probes ride the same throttle: they are two HTTP round trips through nginx,
 * and a page load a minute apart must not multiply into probes. Between samples
 * the stored values are served back, which is what makes this a history rather
 * than a live sensor.
 *
 * Returns `writeFailed` so the caller can report the database honestly: a failed
 * INSERT means the database is not accepting writes, whatever the ping said.
 */
async function sample(
  db: string,
  cutoff: Date,
): Promise<{ pages: PageStatus; inference: string; outcome: string; writeFailed: boolean }> {
  try {
    const last = await prisma.healthCheck.findFirst({
      orderBy: { createdAt: "desc" },
      select: {
        createdAt: true,
        consoleStatus: true,
        chatStatus: true,
        inferenceStatus: true,
        outcomeStatus: true,
      },
    });
    const due = !last || Date.now() - last.createdAt.getTime() >= HEALTH_SAMPLE_INTERVAL_MS;
    if (!due && last) {
      return {
        pages: { console: last.consoleStatus, chat: last.chatStatus },
        inference: last.inferenceStatus,
        outcome: last.outcomeStatus,
        writeFailed: false,
      };
    }
    const [probed, inference, outcome] = await Promise.all([
      Promise.all(PAGES.map((p) => probePage(p.origin, p.path, p.marker))),
      probeInference(),
      recentOutcomeStatus(),
    ]);
    const pages: PageStatus = { console: probed[0], chat: probed[1] };
    await prisma.healthCheck.create({
      data: {
        apiStatus: "ok",
        dbStatus: db,
        consoleStatus: pages.console,
        chatStatus: pages.chat,
        inferenceStatus: inference,
        outcomeStatus: outcome,
      },
    });
    await prisma.healthCheck.deleteMany({ where: { createdAt: { lt: cutoff } } });
    return { pages, inference, outcome, writeFailed: false };
  } catch {
    return { pages: UNKNOWN_PAGES, inference: "unknown", outcome: "unknown", writeFailed: true };
  }
}

/** One-minute background sample; also keeps the page route populated between visits. */
export async function sampleHealthNow(): Promise<void> {
  try {
    const db = await pingDatabase();
    await sample(db, new Date(Date.now() - HEALTH_HISTORY_DAYS * 86400000));
  } catch {
    // The next tick retries; /health reports a down database from the ping itself.
  }
}

const dayKey = (d: Date) => d.toISOString().slice(0, 10);

/** One bucket per day for the last `HEALTH_HISTORY_DAYS`, oldest first. */
function windowDays(): string[] {
  const days: string[] = [];
  for (let i = HEALTH_HISTORY_DAYS - 1; i >= 0; i--) {
    days.push(dayKey(new Date(Date.now() - i * 86400000)));
  }
  return days;
}

/**
 * Aggregate in SQL, one row per day.
 *
 * The last status of each day wins, which is what the previous in-JS loop did
 * (ascending scan, later rows overwrite earlier ones). `array_agg ... ORDER BY
 * created_at DESC` picks it in the database, so ~90 rows cross the wire instead of
 * ~32,000. Returns `null` when the query fails, so the caller can report a
 * degraded database instead of an empty history that looks like no history.
 */
async function readHistory(cutoff: Date) {
  type Row = {
    day: Date;
    api_status: string;
    db_status: string;
    console_status: string;
    chat_status: string;
    inference_status: string;
    outcome_status: string;
  };
  try {
    const daily = await prisma.$queryRaw<Row[]>`
      SELECT date_trunc('day', created_at) AS day,
             (array_agg(api_status     ORDER BY created_at DESC))[1] AS api_status,
             (array_agg(db_status      ORDER BY created_at DESC))[1] AS db_status,
             (array_agg(console_status ORDER BY created_at DESC))[1] AS console_status,
             (array_agg(chat_status    ORDER BY created_at DESC))[1] AS chat_status,
             (array_agg(inference_status ORDER BY created_at DESC))[1] AS inference_status,
             (array_agg(outcome_status ORDER BY created_at DESC))[1] AS outcome_status
      FROM health_checks
      WHERE created_at >= ${cutoff}
      GROUP BY 1
      ORDER BY 1
    `;
    const api = new Map<string, string>();
    const database = new Map<string, string>();
    const console_ = new Map<string, string>();
    const chat = new Map<string, string>();
    const inference = new Map<string, string>();
    const requests = new Map<string, string>();
    for (const row of daily) {
      const key = dayKey(new Date(row.day));
      api.set(key, row.api_status);
      database.set(key, row.db_status);
      console_.set(key, row.console_status);
      chat.set(key, row.chat_status);
      inference.set(key, row.inference_status);
      requests.set(key, row.outcome_status);
    }
    return { api, database, console: console_, chat, inference, requests };
  } catch {
    return null;
  }
}

/**
 * Mounts at `/`, so the route path is `/health`.
 *
 * `startedAt` is passed in rather than imported: uptime is the app's, and a second
 * module reading `Date.now()` at import time would report a different number
 * depending on which module loaded first.
 */
export function healthRoutes(startedAt: number) {
  const router = new Hono();

  router.get("/health", async (c) => {
    const db = await pingDatabase();
    const cutoff = new Date(Date.now() - HEALTH_HISTORY_DAYS * 86400000);
    const { pages, inference, outcome, writeFailed } = await sample(db, cutoff);
    const history = await readHistory(cutoff);
    const days = windowDays();
    const pick = (m: Map<string, string>) => days.map((d) => m.get(d) ?? "unknown");
    const empty = new Map<string, string>();
    const dbStatus = writeFailed || !history ? "down" : db;

    return c.json({
      status: dbStatus === "ok" ? "ok" : "degraded",
      version: pkg.version,
      uptime: Math.floor((Date.now() - startedAt) / 1000),
      timestamp: new Date().toISOString(),
      services: {
        api: { status: "ok", history: pick(history?.api ?? empty) },
        inference: { status: inference, history: pick(history?.inference ?? empty) },
        database: { status: dbStatus, history: pick(history?.database ?? empty) },
        /*
         * The two page documents. Listed separately from `api` on purpose: they are
         * separate bundles, so one can be down while the other and the API are
         * fine, and a combined "the site works" badge would hide exactly that.
         */
        console: { status: pages.console, history: pick(history?.console ?? empty) },
        chat: { status: pages.chat, history: pick(history?.chat ?? empty) },
        requests: { status: outcome, history: pick(history?.requests ?? empty) },
      },
    });
  });

  return router;
}