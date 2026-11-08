import { Hono } from "hono";
import { requirePermission } from "../middleware/roles.js";
import { authMiddleware } from "../middleware/auth.js";
import { may } from "../middleware/roles.js";
import {
  csvHeader,
  csvRow,
  exportColumns,
  exportRows,
  monthOf,
  monthWindow,
  type ExportKind,
} from "../services/billing.js";

/**
 * Usage export (T3-2).
 *
 * ## Why the export is streamed
 *
 * A year of a busy gateway is hundreds of thousands of requests. Building that array in
 * memory to serialise it once would spike the process for a report - on a gateway whose
 * whole design goal is to serve many concurrent requests in little memory. The rows are
 * pulled in batches of 1000 and written to the response as they arrive, so the export
 * costs the same whether it is a day or a year.
 *
 * ## The permission split
 *
 * `usage.view` is enough for your OWN usage. Seeing everyone's requires `usage.viewAll`,
 * and that applies to the per-user breakdown and to the whole-instance export - a filter
 * that only removed the names would still be other people's spend.
 */
export const billingRoutes = new Hono();

billingRoutes.use("*", authMiddleware);

const KINDS: ExportKind[] = ["requests", "models", "providers", "users", "days"];

function parseKind(raw: string | undefined): ExportKind {
  return KINDS.includes(raw as ExportKind) ? (raw as ExportKind) : "requests";
}

/**
 * The window for an export.
 *
 * `from`/`to` are explicit ISO dates, or a `month=YYYY-MM` shorthand. The window is
 * half-open, so an export for August and one for September cannot both contain a request
 * made at midnight on the 1st.
 */
function parseWindow(c: { req: { query: (k: string) => string | undefined } }): { from: Date; to: Date } | { error: string } {
  const month = c.req.query("month");
  if (month) {
    const window = monthWindow(month);
    if (!window) return { error: `"${month}" is not a month. Use YYYY-MM.` };
    return window;
  }
  const from = c.req.query("from");
  const to = c.req.query("to");
  if (!from || !to) {
    // Defaulting to the current month is friendlier than refusing, and matches what the
    // statement page shows on load.
    const window = monthWindow(monthOf(new Date()));
    if (!window) return { error: "Could not work out the current month." };
    return window;
  }
  const fromDate = new Date(from);
  const toDate = new Date(to);
  if (Number.isNaN(fromDate.getTime()) || Number.isNaN(toDate.getTime())) {
    return { error: "from and to must be ISO dates." };
  }
  if (toDate <= fromDate) return { error: "to must be after from." };
  return { from: fromDate, to: toDate };
}

/** CSV by default, JSON on request. */
billingRoutes.get("/export", requirePermission("usage.view"), async (c) => {
  const window = parseWindow(c);
  if ("error" in window) {
    return c.json({ success: false, error: { code: "INVALID_WINDOW", message: window.error } }, 400);
  }

  const kind = parseKind(c.req.query("kind"));
  const format = (c.req.query("format") ?? "csv").toLowerCase();
  if (format !== "csv" && format !== "json") {
    return c.json({ success: false, error: { code: "INVALID_FORMAT", message: 'format must be "csv" or "json".' } }, 400);
  }

  /*
   * Scoping. `viewAll` widens to the whole instance; without it the export is the
   * caller's own rows, which is also why asking for the per-user breakdown is refused
   * rather than quietly filtered.
   */
  const viewAll = may(c, "usage.viewAll");
  const wantsUsers = kind === "users" || c.req.query("include") === "users";
  if (wantsUsers && !viewAll) {
    return c.json(
      { success: false, error: { code: "FORBIDDEN", message: "Seeing every user's usage requires the usage.viewAll permission." } },
      403,
    );
  }
  const userId = viewAll && c.req.query("scope") === "all" ? null : (c.get("userId") as string);

  const filename = `waypoint-${kind}-${window.from.toISOString().slice(0, 10)}-${window.to.toISOString().slice(0, 10)}.${format}`;
  const columns = exportColumns(kind);

  if (format === "json") {
    // JSON is small enough to buffer where the caller asked for it explicitly: it is for
    // a script, not for a spreadsheet, and a JSON array cannot be streamed as valid JSON
    // without extra framing that would surprise a consumer.
    const rows: Record<string, unknown>[] = [];
    for await (const row of exportRows({ window, userId, kind, includeUsers: viewAll })) rows.push(row);
    return new Response(JSON.stringify({ window, kind, count: rows.length, data: rows }, null, 2), {
      headers: {
        "Content-Type": "application/json",
        "Content-Disposition": `attachment; filename="${filename}"`,
      },
    });
  }

  const encoder = new TextEncoder();
  const body = new ReadableStream<Uint8Array>({
    async start(controller) {
      try {
        controller.enqueue(encoder.encode(`${csvHeader(Object.fromEntries(columns.map((k) => [k, k])))}\n`));
        for await (const row of exportRows({ window, userId, kind, includeUsers: viewAll })) {
          controller.enqueue(encoder.encode(`${csvRow(row, columns)}\n`));
        }
        controller.close();
      } catch (err) {
        // A streamed response has already sent a 200, so the failure cannot be a status
        // code - it is aborted, and the client sees a truncated file rather than a
        // silently empty one.
        controller.error(err);
      }
    },
  });

  return new Response(body, {
    headers: {
      "Content-Type": "text/csv; charset=utf-8",
      "Content-Disposition": `attachment; filename="${filename}"`,
      // No buffering: this is the same reason the SSE paths set it.
      "Cache-Control": "no-store",
    },
  });
});

