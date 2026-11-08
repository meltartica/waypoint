/**
 * Request logging, off the response's critical path.
 *
 * The row used to be written by `await`ing a SELECT (the price lookup) and an
 * INSERT *inside* the streaming generator, before it returned. The route only
 * emits its terminal frame (`data: [DONE]`, `message_stop`, `response.completed`)
 * once the generator has finished, so the client's stream could not close until
 * the database had been written to twice. Same for `chat()`, which additionally
 * `await`ed an `account.update` for `lastUsedAt` before returning the answer.
 *
 * None of that needs to be in front of the user. It is bookkeeping: the answer is
 * already generated and the caller is waiting on nothing but us.
 *
 * So logging is queued and drained in the background:
 *
 * - **Bounded.** The queue refuses work past `MAX_PENDING` and counts what it
 *   dropped. An unbounded queue is a memory leak with a nice name; refusing is
 *   the honest failure, and the drop is reported rather than hidden.
 * - **Sequential.** One write at a time keeps the connection pool free for the
 *   requests that are actually serving a caller, and a few ms per insert is far
 *   more throughput than this gateway produces.
 * - **Flushed on shutdown.** Otherwise every stop loses the last few rows, and a
 *   redeploy would quietly clip the tail off the request log.
 *
 * The trade is explicit: a hard crash (SIGKILL, power loss) can lose rows that
 * were queued but not yet written. That is the right way round — the request log
 * is for visibility, and blocking a user's answer on it is not.
 */
import type { TokenUsage } from "@waypoint/types";
import { logger } from "@waypoint/utils";
import { prisma } from "./prisma.js";
import { computeCost, priceFor } from "./pricing.js";
import { storeRequestBody, type ReplayBody } from "./request-replay.js";
import { notify } from "./webhooks.js";

export interface RequestLogEntry {
  userId: string;
  provider: string;
  model: string;
  usage: TokenUsage;
  latencyMs: number;
  /** Time to first visible token. Null for buffered calls. */
  ttftMs?: number | null;
  /** `success` unless this records a failed attempt. */
  status?: "success" | "failed" | "rate_limited";
  statusCode?: number;
  error?: string | null;
  /** The account that served it, so `lastUsedAt` can be touched in the same job. */
  accountId?: string | null;
  /** Did the caller ask for a stream, independent of what came back. */
  streamRequested?: boolean | null;
  outcome?: string | null;
  upstreamAttempts?: number | null;
  quarantinedSkips?: number | null;
  /*
   * Attribution. These four columns existed and nothing ever wrote them, so the
   * request log could not answer "which key made this call" even though
   * `requireCaller` resolves the key on every protocol surface, and the request
   * drawer listed them as "not recorded".
   *
   * Null is meaningful for the first two: a dashboard JWT has no gateway key
   * behind it. `clientIp`/`userAgent` are null when the caller sent no headers
   * and reached the API without a proxy to supply an address.
   */
  gatewayKeyId?: string | null;
  gatewayKeyPrefix?: string | null;
  clientIp?: string | null;
  userAgent?: string | null;
  /**
   * The replayable projection of this request (T3-1), when the caller wants it stored.
   *
   * Built by the caller rather than here: only the code holding the `ChatRequest` knows
   * which fields describe the request rather than this transport, and a log writer that
   * guessed would store an abort signal or an MCP opt-in and invite a replay of either.
   */
  replayBody?: ReplayBody | null;
}

/** How many jobs may be waiting. Past this, logging is dropped, not queued. */
const MAX_PENDING = Number(process.env.REQUEST_LOG_QUEUE_MAX ?? 500);

let pending: (() => Promise<void>)[] = [];
/**
 * The in-flight drain, shared by every caller.
 *
 * This must be awaited rather than tested-and-skipped. The first version returned
 * early when a drain was already running, so `flushRequestLog` resolved while the
 * queue was still being written and shutdown lost rows that it had just been
 * handed — the exact failure the flush exists to prevent. Awaiting the same
 * promise makes "flush" mean "wait for the write that is happening".
 *
 * The loop below re-checks `pending` after every awaited job, so a row queued
 * while a drain is running is picked up by that same run. There is no `await`
 * between the final emptiness check and clearing this promise, so a row can never
 * be stranded in the queue with no drain scheduled.
 */
let drainPromise: Promise<void> | null = null;
let written = 0;
let dropped = 0;
/** Set once a drop has been reported, so the warning is not repeated per row. */
let dropWarned = false;

/**
 * Queue one job, or drop it when the queue is full.
 *
 * Shared by the two writers below so the bound and the drop counter cannot drift
 * apart, and so a queue-full warning is reported once rather than per entry point.
 */
function enqueue(job: () => Promise<void>): void {
  if (pending.length >= MAX_PENDING) {
    dropped++;
    if (!dropWarned) {
      dropWarned = true;
      logger.error(
        `Request log queue full (${MAX_PENDING}); dropping rows. Usage analytics will under-report until it drains.`,
      );
    }
    return;
  }

  pending.push(job);
  void drain();
}

/**
 * Refresh an account's `lastUsedAt` WITHOUT writing a usage row.
 *
 * Used for a key that carries `noLog`: the row is suppressed, but "when was this
 * account last used" is account health rather than usage history, and the
 * accounts page displays it. Goes through the same queue so it cannot put a write
 * in front of a caller's answer.
 */
export function touchAccountUse(accountId: string | null | undefined): void {
  if (!accountId) return;
  enqueue(async () => {
    try {
      await prisma.account.update({ where: { id: accountId }, data: { lastUsedAt: new Date() } });
    } catch {
      // Account gone; nothing to record it against.
    }
  });
}

/**
 * Queue one request row.
 *
 * Never throws and never blocks: the caller has an answer to deliver, and a
 * logging problem must not become the user's problem.
 */
export function logRequest(entry: RequestLogEntry): void {
  enqueue(async () => {
    if (entry.status && entry.status !== "success") {
      /*
       * Alert here rather than in each route's failure path: this function is the
       * single place every failed request passes through, whatever protocol it
       * arrived on and whether it was streamed or buffered, so an alert cannot be
       * forgotten by a surface added later.
       *
       * A client abort is excluded on purpose - the caller already knows, because
       * they left. It is recorded as an OUTCOME (`client_abort`) with a `failed`
       * status, so the check has to be on the outcome.
       */
      if (entry.outcome !== "client_abort") {
        notify({
          type: "request.failed",
          userId: entry.userId,
          // One alert per provider+model per key per window: a provider outage
          // fails every request, and a thousand identical alerts is not a signal.
          dedupeKey: `${entry.provider}:${entry.model}:${entry.gatewayKeyId ?? "-"}`,
          payload: {
            provider: entry.provider,
            model: entry.model,
            status: entry.status,
            statusCode: entry.statusCode ?? null,
            error: entry.error?.slice(0, 300) ?? null,
            upstreamAttempts: entry.upstreamAttempts ?? null,
            gatewayKeyPrefix: entry.gatewayKeyPrefix ?? null,
          },
        });
      }

      const failedRow = await prisma.request.create({
        data: {
          userId: entry.userId,
          provider: entry.provider,
          model: entry.model,
          // A failed attempt bills nothing, so tokens and cost stay at zero. The
          // row is kept for visibility, not for spend accounting.
          inputTokens: 0,
          outputTokens: 0,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          cost: 0,
          unpriced: false,
          latencyMs: entry.latencyMs,
          statusCode: entry.statusCode ?? 502,
          status: entry.status,
          error: entry.error?.slice(0, 500) ?? null,
          streamRequested: entry.streamRequested ?? null,
          outcome: entry.outcome ?? null,
          upstreamAttempts: entry.upstreamAttempts ?? null,
          quarantinedSkips: entry.quarantinedSkips ?? null,
          gatewayKeyId: entry.gatewayKeyId ?? null,
          gatewayKeyPrefix: entry.gatewayKeyPrefix ?? null,
          clientIp: entry.clientIp ?? null,
          userAgent: entry.userAgent?.slice(0, 500) ?? null,
        },
        select: { id: true },
      });

      /*
       * The replay body on the FAILURE path too (T3-1).
       *
       * This branch returns early, so the first version stored a body only for calls
       * that succeeded - which left exactly the rows someone wants to retry ("the
       * account was disabled, run it again") as the ones with nothing stored. The
       * original test caught it by failing to find a body for a 502.
       */
      if (entry.replayBody) await storeRequestBody(failedRow.id, entry.replayBody);
      return;
    }

    // Price from the synced models.dev catalog. A model with no price is recorded
    // at cost 0 and flagged unpriced, never estimated.
    const price = await priceFor(entry.provider, entry.model);
    const { cost, unpriced } = computeCost(price, entry.provider, entry.usage);

    const created = await prisma.request.create({
      data: {
        userId: entry.userId,
        provider: entry.provider,
        model: entry.model,
        inputTokens: entry.usage.inputTokens,
        outputTokens: entry.usage.outputTokens,
        // Without these the cache-aware cost maths would always see zero.
        cacheReadTokens: entry.usage.cacheReadTokens ?? 0,
        cacheWriteTokens: entry.usage.cacheWriteTokens ?? 0,
        cost,
        unpriced,
        latencyMs: entry.latencyMs,
        ttftMs: entry.ttftMs ?? null,
        status: "success",
        statusCode: 200,
        streamRequested: entry.streamRequested ?? null,
        outcome: entry.outcome ?? null,
        upstreamAttempts: entry.upstreamAttempts ?? null,
        quarantinedSkips: entry.quarantinedSkips ?? null,
        gatewayKeyId: entry.gatewayKeyId ?? null,
        gatewayKeyPrefix: entry.gatewayKeyPrefix ?? null,
        clientIp: entry.clientIp ?? null,
        userAgent: entry.userAgent?.slice(0, 500) ?? null,
      },
      select: { id: true },
    });

    /*
     * The replay body (T3-1), written in its own table so this one stays the shape every
     * reader already expects. Only for a call that can BE replayed: a cache hit has no
     * `ChatRequest` behind it, and `replayableBody` returns null for it naturally.
     */
    if (entry.replayBody) await storeRequestBody(created.id, entry.replayBody);

    if (entry.accountId) {
      /*
       * Its own try/catch: an account deleted mid-flight must not fail the job,
       * because the request row above is the part that matters and it is already
       * written. `lastUsedAt` only feeds the latency-optimised ordering.
       */
      try {
        await prisma.account.update({
          where: { id: entry.accountId },
          data: { lastUsedAt: new Date() },
        });
      } catch {
        // Account gone; nothing to record it against.
      }
    }
  });
}

/** Write everything queued, then resolve. */
function drain(): Promise<void> {
  if (drainPromise) return drainPromise;

  const run = (async () => {
    while (pending.length > 0) {
      const job = pending.shift()!;
      try {
        await job();
        written++;
      } catch (err) {
        // A logging failure is reported and skipped; it must not stop the drain
        // loop, or one bad row would wedge every later one.
        logger.error(`Failed to write a request log row: ${(err as Error)?.message ?? err}`);
      }
    }
  })();

  drainPromise = run;
  // Cleared here rather than in a `finally` inside the loop: an async body that
  // never suspends would clear the flag before the assignment above ran, leaving
  // a resolved promise cached forever and every later row stranded behind it.
  void run.finally(() => {
    if (drainPromise === run) {
      drainPromise = null;
      dropWarned = false;
    }
  });

  return run;
}

/**
 * Drain the queue within a deadline, for shutdown.
 *
 * Returns whether it finished. A timeout is not an error: the process is
 * stopping and losing the tail is better than hanging a container restart.
 */
export async function flushRequestLog(timeoutMs = 5000): Promise<boolean> {
  // An in-flight drain also has to be waited for: it is writing rows that are no
  // longer in `pending`.
  if (!drainPromise && pending.length === 0) return true;
  let timedOut = false;
  const timer = new Promise<void>((resolve) =>
    setTimeout(() => {
      timedOut = true;
      resolve();
    }, timeoutMs).unref?.(),
  );
  await Promise.race([drain(), timer]);
  if (timedOut) {
    logger.warn(`Request log flush timed out with ${pending.length} row(s) unwritten.`);
  }
  return !timedOut;
}

/** Counters for a health endpoint or a test. */
export function requestLogStats(): { pending: number; written: number; dropped: number } {
  return { pending: pending.length, written, dropped };
}
