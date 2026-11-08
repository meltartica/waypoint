/**
 * The worker entrypoint: the process that owns the once-only timers.
 *
 * It is the same image and the same code as the API, minus the routes. That is
 * deliberate - a scheduled task must go through the ordinary provider path so it is
 * routed, budgeted, charged and logged exactly like a request its owner made, and
 * the only way to guarantee that is to run the same code that serves requests
 * rather than a second implementation beside it.
 *
 * What it does NOT do:
 *   - serve the API. nginx resolves the DNS name `api`, which this container does
 *     not answer to, so nothing can route a user request here by mistake. The HTTP
 *     listener below exists only so a healthcheck has something to ask.
 *   - seed roles or run first-run setup. That belongs to whoever serves the setup
 *     screen, and duplicating it would mean two processes racing to insert the same
 *     rows.
 *   - apply the schema. `migrate` does that once, before either process starts.
 *
 * Keep the log line at boot: "the tasks are not running" is otherwise invisible,
 * because the symptom is silence rather than an error.
 */
import { createServer } from "node:http";
import { loadInstanceSettings, startSettingsRefresh } from "./services/instance-settings.js";
import { startBackgroundWork, stopBackgroundWork } from "./services/background-work.js";
import { flushRequestLog, requestLogStats } from "./services/request-log.js";
import { auditStats, flushAudit } from "./services/audit.js";

const port = Number(process.env.WORKER_PORT) || 3003;

/*
 * The settings snapshot BEFORE the timers, for the same reason the API loads it
 * before serving: the price interval and the task wording are read from it, and a
 * timer that starts first computes a default where an operator has set something
 * else.
 */
await loadInstanceSettings();
startSettingsRefresh();

startBackgroundWork();

/*
 * A health endpoint, and nothing else. `/healthz` is what the compose healthcheck
 * asks; any other path answers 404 so an accidental proxy to this container fails
 * loudly instead of half-working.
 *
 * `node:http` rather than `Bun.serve` because this workspace typechecks against the
 * Node types only (`Bun` is not a declared global here), and this file has no
 * reason to be the exception.
 */
const server = createServer((request, response) => {
  const { pathname } = new URL(request.url ?? "/", `http://127.0.0.1:${port}`);
  if (pathname === "/healthz") {
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify({ ok: true, role: "worker", background: "running" }));
    return;
  }
  response.writeHead(404, { "content-type": "text/plain" });
  response.end("This process is the worker. Use the api service.\n");
});
server.listen(port, "0.0.0.0");

console.log(`🛠  Waypoint worker running on http://localhost:${port} (timers owned here)`);

/*
 * Shutdown. A scheduled run writes a `requests` row through the background queue,
 * so without the flush a restart during a sweep would lose the record of a call
 * that was actually billed. The deadline matters as much as the flush: a container
 * that refuses to stop is worse than a lost row.
 */
let shuttingDown = false;
for (const signal of ["SIGTERM", "SIGINT"] as const) {
  process.on(signal, () => {
    if (shuttingDown) return;
    shuttingDown = true;
    stopBackgroundWork();
    server.close();
    void flushRequestLog(5_000).finally(() => {
      const stats = requestLogStats();
      if (stats.dropped > 0) {
        console.warn(`Request log dropped ${stats.dropped} row(s) while this process ran.`);
      }
      void flushAudit().finally(() => {
        const audit = auditStats();
        if (audit.pending > 0 || audit.dropped > 0) {
          console.warn(
            `Audit log dropped ${audit.dropped} row(s), ${audit.pending} still queued.`,
          );
        }
        process.exit(0);
      });
    });
  });
}
