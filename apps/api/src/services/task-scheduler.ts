/**
 * The loop that makes a scheduled task actually happen.
 *
 * A task is a stored prompt plus a cron schedule, so running one is "ask the
 * gateway, as its owner, and keep the answer". Nothing about that needs a queue:
 * the query that finds due work is one indexed read, and the answer is written
 * back onto the same row. `nextRunAt` is the only state, which is what makes the
 * sweep safe to repeat — a run that crashes before it can record an outcome
 * simply comes due again.
 *
 * Two things are deliberate and worth keeping:
 *
 *  - **It runs as the task's owner.** `recordTaskRun`/`dueTasks` are the
 *    cross-user functions; everything the provider call does — routing, quota,
 *    the `requests` row, the cost — goes through the normal caller path with that
 *    person's `userId`, so a scheduled task shows up in their usage exactly like
 *    a request they made themselves, because that is what it is.
 *
 *  - **A missing model is a recorded failure, not a silent skip.** The prompt is
 *    the point of the task and the model is the only thing that can run it;
 *    marking the run failed (and advancing `nextRunAt`) says so once instead of
 *    retrying every minute forever.
 */

import { providerService } from "./provider.js";
import { dueTasks, recordTaskRun, taskPrompt } from "../routes/scheduled-tasks.js";
import { withLease } from "./lease.js";

/** How often due work is looked for. A minute is the resolution of a cron field. */
const SWEEP_MS = 60_000;

/**
 * Ceiling on one run. A scheduled task that hangs would hold its slot until the
 * process restarted, and the next sweep would find it still due.
 */
const RUN_TIMEOUT_MS = 5 * 60_000;

/** Per sweep, so a backlog cannot stampede the provider in one minute. */
const MAX_PER_SWEEP = 20;

/**
 * How long the sweep lease is held. One sweep can run 20 tasks of up to
 * `RUN_TIMEOUT_MS` each, so this has to cover the worst case; `withLease` renews
 * while it runs, so the value only has to survive a holder that died mid-sweep.
 */
const LEASE_TTL_MS = 15 * 60_000;

let timer: ReturnType<typeof setInterval> | null = null;
/** One sweep at a time: a slow provider call must not overlap the next tick. */
let sweeping = false;

async function runTask(task: {
  id: string;
  userId: string;
  name: string;
  /** Still ciphertext, as `dueTasks` returns it: `taskPrompt` is the way in. */
  prompt: string;
  provider: string | null;
  model: string | null;
}): Promise<void> {
  const prompt = await taskPrompt(task);
  if (!prompt) {
    await recordTaskRun(task.id, {
      status: "failed",
      error: "The stored prompt could not be read. Re-save the task to rewrite it with the current key.",
    });
    return;
  }

  if (!task.model) {
    await recordTaskRun(task.id, {
      status: "failed",
      error: "No model is set on this task, so there was nothing to run it on. Edit the task and pick one.",
    });
    return;
  }

  try {
    const response = await providerService.chat(
      {
        userId: task.userId,
        // Not a gateway key and not the dashboard: this is the scheduler, and the
        // user agent is what makes its rows distinguishable in the request log.
        gatewayKeyId: null,
        gatewayKeyPrefix: null,
        clientIp: null,
        userAgent: "waypoint-task-scheduler",
        /*
         * A task that named a provider routes only through it. Reusing the
         * connection filter is what makes "run this on Anthropic" mean what it
         * says, rather than "prefer Anthropic" — a task whose model only exists
         * somewhere else should fail loudly, not quietly run elsewhere.
         */
        allowedConnections: task.provider ? [task.provider] : null,
        tenantId: null,
        autoResolve: false,
        // Usage the person cannot see in their own Cost page would be the kind of
        // hidden spend this gateway exists to make visible.
        noLog: false,
      },
      {
        model: task.model,
        messages: [{ role: "user", content: prompt }],
        stream: false,
        signal: AbortSignal.timeout(RUN_TIMEOUT_MS),
      },
    );

    await recordTaskRun(task.id, { status: "success", output: response.content ?? "" });
  } catch (err: any) {
    await recordTaskRun(task.id, { status: "failed", error: err?.message ?? String(err) });
  }
}

/**
 * Run everything that is due. Exported so a test (or an operator) can drive one
 * sweep without waiting for the clock.
 */
export async function runDueTasks(now: Date = new Date()): Promise<number> {
  const due = await dueTasks(now);
  if (due.length === 0) return 0;

  /*
   * Sequential on purpose. These are real provider calls that cost real money,
   * and firing twenty at once would spend the whole budget of a minute in one
   * burst while competing with the user's own interactive requests for the same
   * accounts.
   */
  const batch = due.slice(0, MAX_PER_SWEEP);
  for (const task of batch) await runTask(task);

  if (due.length > batch.length) {
    // The rest stay due and are picked up by the next sweep.
    console.warn(`[tasks] ${due.length - batch.length} scheduled task(s) deferred to the next sweep.`);
  }

  return batch.length;
}

/**
 * Start the sweep. Also exported as a stopper so a test can leave no timer
 * behind.
 */
export function startTaskScheduler(intervalMs = SWEEP_MS): () => void {
  if (timer) return stopTaskScheduler;

  /*
   * `sweeping` covers THIS process; the lease covers every other one. Both are
   * needed: the boolean stops a slow sweep stacking on the next tick here, and the
   * lease stops two workers - or an old and a new container overlapping during a
   * restart - from each running the same due task and each paying for it.
   */
  const sweep = (label: string) => {
    if (sweeping) return;
    sweeping = true;
    void withLease("scheduled-tasks", LEASE_TTL_MS, () => runDueTasks())
      .catch((err) => console.error(`[tasks] ${label} sweep failed:`, err?.message ?? err))
      .finally(() => {
        sweeping = false;
      });
  };

  /*
   * The first sweep is delayed rather than immediate: a boot-time stampede
   * competes with role seeding and the price snapshot for the same connection
   * pool, and a task that came due while the process was down will still be due
   * a minute from now.
   */
  const boot = setTimeout(() => sweep("boot"), 15_000);
  boot.unref?.();

  timer = setInterval(() => sweep("scheduled"), intervalMs);
  timer.unref?.();

  console.info(`[tasks] scheduler started: sweeping every ${Math.round(intervalMs / 1000)}s`);
  return stopTaskScheduler;
}

export function stopTaskScheduler(): void {
  if (timer) clearInterval(timer);
  timer = null;
}
