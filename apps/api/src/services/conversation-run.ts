/**
 * Server-owned generation: the answer keeps arriving after the tab that asked for it.
 *
 * ## Why this exists
 *
 * The chat shell used to stream from `/v1/chat/completions` and write the transcript
 * afterwards. Two consequences, both bugs:
 *
 *  - a refresh (or a phone lock, or a different device) lost the turn entirely, because the
 *    deltas only ever existed in that tab's memory;
 *  - the assistant message row did not exist until the turn ENDED, so nothing could show
 *    "still working" on a second device.
 *
 * A run fixes both by making the server the owner of the stream. `startConversationRun`
 * creates the run AND the assistant message row up front, then writes into that row as
 * tokens arrive. Any client that loads the conversation sees the partial answer and can
 * poll for the rest.
 *
 * ## What is deliberately NOT here
 *
 * No queue, no worker process, no Redis. The generation is a promise in the API process
 * that started it. That is enough for "the answer survives a refresh" and costs one row;
 * an at-least-once queue would need a lease, a reaper and an idempotency key, and none of
 * that buys anything until the work is longer than a single HTTP request's worth of
 * patience. It does mean a process restart loses a running turn: the run stays "running"
 * and the sweeper marks it failed on the next boot, so a client never polls forever.
 */
import type { ChatRequest, Message } from "@waypoint/types";
import { prisma } from "./prisma.js";
import { providerService, type Caller } from "./provider.js";
import { logger } from "@waypoint/utils";
import { captureMemories } from "./memory-capture.js";
import { titleForRun } from "./conversation-title.js";
import { applyEvent, closeLive, textOf } from "./conversation-segments.js";
import { publishRunUpdate } from "./conversation-run-live.js";

/**
 * This process's identity, for run ownership.
 *
 * Docker sets HOSTNAME to the container id and compose sets it per service, so it is stable for the
 * life of the process and distinct between replicas - which is all the heartbeat sweep needs.
 */
const REPLICA_ID = process.env.HOSTNAME ?? "api";

/**
 * How long a run may go without a heartbeat before another process may call it dead.
 *
 * The run writes every second while it is alive, so this is ~45 missed writes: long enough that a
 * database hiccup or a paused event loop is not mistaken for a crash, short enough that a client is
 * not left polling a corpse.
 */
const HEARTBEAT_STALE_MS = 45_000;

/** How often a running answer is written to the message row. */
const PERSIST_EVERY_MS = 250;

/**
 * Live runs in THIS process, so a cancel can reach the generator.
 *
 * Process-local on purpose: a run is owned by the process that started it, so the abort
 * signal lives in the same memory. A cancel that arrives at another replica is a no-op
 * rather than a wrong answer - the row is still marked cancelled there.
 */
const controllers = new Map<string, AbortController>();

/** The transcript shape the client already renders. Mirrors `Segment` in the chat shell. */
export type Segment = Record<string, unknown>;

export interface StartedRun {
  runId: string;
  messageId: string;
}

/** Accumulate stream events into the client's segment list. */
export async function startConversationRun(opts: {
  caller: Caller;
  userId: string;
  conversationId: string;
  request: ChatRequest;
}): Promise<StartedRun> {
  const run = await prisma.conversationRun.create({
    data: {
      conversationId: opts.conversationId,
      userId: opts.userId,
      status: "running",
      messageId: "",
      // Who owns it, and from when: see `recoverInterruptedRuns`.
      replicaId: REPLICA_ID,
      heartbeatAt: new Date(),
    },
    select: { id: true },
  });

  /*
   * The assistant row exists BEFORE the first token, so a client that opens the
   * conversation while the model is thinking sees the turn (and its spinner) rather than
   * an empty transcript that fills in later.
   */
  const message = await prisma.conversationMessage.create({
    data: { conversationId: opts.conversationId, role: "assistant", content: "", segments: [] as never },
    select: { id: true },
  });
  await prisma.conversationRun.update({ where: { id: run.id }, data: { messageId: message.id } });

  void execute(opts, run.id, message.id).catch((err) => {
    // `execute` handles its own failures; this is the last-resort net so a throw cannot
    // leave a run "running" forever.
    logger.error(`conversation run ${run.id} crashed: ${err?.message ?? err}`);
  });

  return { runId: run.id, messageId: message.id };
}

async function execute(
  opts: { caller: Caller; userId: string; conversationId: string; request: ChatRequest },
  runId: string,
  messageId: string,
): Promise<void> {
  const controller = new AbortController();
  controllers.set(runId, controller);

  const segments: Segment[] = [];
  let lastWrite = 0;
  let model: string | null = opts.request.model;
  let provider: string | null = null;
  let usage: any = null;
  let firstTokenAt: number | null = null;
  let lastLive = 0;
  const startedAt = Date.now();

  const flush = async () => {
    lastWrite = Date.now();
    await prisma.conversationMessage.update({
      where: { id: messageId },
      data: { content: textOf(segments), segments: segments as never, ...(model ? { model } : {}) },
    });
    /*
     * The heartbeat rides this write, so the two can never disagree: a run whose text is being
     * flushed is by definition alive, and a run whose heartbeat is stale wrote nothing.
     */
    await prisma.conversationRun.update({ where: { id: runId }, data: { heartbeatAt: new Date() } });
  };

  try {
    for await (const event of providerService.chatStream(opts.caller, {
      ...opts.request,
      // Threaded through the stream so a cancel from another device stops the work, the
      // same way a closed tab does on the direct path (AGENTS §6).
      signal: controller.signal,
    } as ChatRequest)) {
      applyEvent(segments, event);
      if (event?.type === "text" && firstTokenAt === null && String(event.delta ?? "").length > 0) {
        // The first VISIBLE token, which is what TTFT measures (AGENTS §6): reasoning is
        // not the answer, and a turn that only thought for 3s did not start answering.
        firstTokenAt = Date.now();
      }
      if (event?.type === "usage") usage = event.usage;
      if (event?.type === "done") {
        model = event.model ?? model;
        provider = event.provider || provider;
        usage = event.usage ?? usage;
      }
      if ((event?.type === "tool_call" || event?.type === "tool_result" || Date.now() - lastLive > 40) && event?.type !== "usage" && event?.type !== "done") {
        lastLive = Date.now();
        publishRunUpdate(runId, { model, provider, segments, usage, startedAt, firstTokenAt });
      }
      if (Date.now() - lastWrite > PERSIST_EVERY_MS) await flush();
    }

    /*
     * The telemetry the transcript's footer shows rides on the message row: tokens,
     * latency and time-to-first-token are measurements of THIS turn, and the run is the
     * only thing that saw them.
     */
    await prisma.conversationMessage.update({
      where: { id: messageId },
      data: {
        content: textOf(segments),
        segments: segments as never,
        ...(model ? { model } : {}),
        ...(provider ? { provider } : {}),
        ...(usage?.total_tokens ? { tokens: usage.total_tokens } : {}),
        ...(usage?.completion_tokens ? { outputTokens: usage.completion_tokens } : {}),
        latencyMs: Date.now() - startedAt,
        ...(firstTokenAt ? { ttftMs: firstTokenAt - startedAt } : {}),
      },
    });
    await prisma.conversationRun.update({
      where: { id: runId },
      data: {
        status: controller.signal.aborted ? "cancelled" : "done",
        ...(model ? { model } : {}),
        // The run row carries the attribution too: a client resuming a finished run reads why and
        // where from IT, not from the transcript row.
        ...(provider ? { provider } : {}),
        finishedAt: new Date(),
      },
    });
    // Appending is activity, which is what moves a conversation up the history list.
    await prisma.conversation.update({ where: { id: opts.conversationId }, data: { updatedAt: new Date() } });
    publishRunUpdate(runId, { status: controller.signal.aborted ? "cancelled" : "done", model, provider, segments, usage, startedAt, firstTokenAt });

    /*
     * Title the conversation from its first turn - with the MODEL.
     *
     * This path appended the user's message and never named the thread, so every conversation started
     * from the chat shell stayed "New chat" (the title rule only ran on
     * `POST /conversations/:id/messages`, which the shell no longer uses). Awaited, not fire-and-forget:
     * the client invalidates the conversation list the moment the run reports done, so a title written
     * after that would need another refresh to appear.
     */
    const title = await titleForRun({
      caller: opts.caller,
      conversationId: opts.conversationId,
      model: opts.request.model,
      messages: opts.request.messages,
      answer: textOf(segments),
    });
    if (title) {
      await prisma.conversation
        .update({ where: { id: opts.conversationId }, data: { title } })
        .catch(() => {});
    }

    /*
     * "Learn from my conversations", when the person turned it on.
     *
     * Fire-and-forget, after the run is marked done: the answer is already visible and the
     * client is already polling a finished row, so an extraction call (which costs a provider
     * round trip) must not delay it. `captureMemories` checks the toggle itself and never
     * throws, so a gateway with the feature off pays one indexed read per turn and nothing else.
     */
    if (model) {
      void captureMemories({
        userId: opts.userId,
        provider: provider || "",
        model,
        /*
         * The user's own words, taken from the request this run was started with: the last
         * message is the turn the answer belongs to, which is the half the extractor needs.
         */
        prompt: String(
          [...(opts.request.messages ?? [])]
            .reverse()
            .find((message) => message.role === "user")?.content ?? "",
        ),
        answer: textOf(segments),
        conversationId: opts.conversationId,
      });
    }
  } catch (err: any) {
    const cancelled = controller.signal.aborted;
    closeLive(segments);
    /*
     * A failure leaves what was produced plus an error segment, rather than blanking the
     * turn: a half answer with "that stopped" is more useful than nothing, and the client
     * renders an error segment the same way it renders the rest.
     */
    if (!cancelled && segments.length === 0) {
      segments.push({ kind: "text", text: `The answer could not be generated: ${err?.message ?? "unknown error"}` });
    }
    await prisma.conversationMessage
      .update({ where: { id: messageId }, data: { content: textOf(segments), segments: segments as never } })
      .catch(() => {});
    await prisma.conversationRun
      .update({
        where: { id: runId },
        data: {
          status: cancelled ? "cancelled" : "error",
          error: cancelled ? null : (err?.message ?? String(err)),
          finishedAt: new Date(),
        },
      })
      .catch(() => {});
    publishRunUpdate(runId, { status: cancelled ? "cancelled" : "error", error: cancelled ? null : (err?.message ?? String(err)), model, provider, segments, usage, startedAt, firstTokenAt });
    logger.warn(`conversation run ${runId} ${cancelled ? "cancelled" : "failed"}: ${err?.message ?? err}`);
  } finally {
    controllers.delete(runId);
  }
}

/** Stop a run. Returns false when it is not running in this process. */
export function cancelConversationRun(runId: string): boolean {
  const controller = controllers.get(runId);
  if (!controller) return false;
  controller.abort();
  return true;
}

/**
 * Mark runs whose owner is gone as `interrupted`, keeping whatever they had written.
 *
 * Called at boot, and safe with N replicas: the heartbeat decides, not the boot. Failing every
 * `running` row - which is what this used to do - kills another replica's live turn whenever one
 * replica restarts, and a run that is merely slow would be killed by its own process coming back.
 *
 * `interrupted` rather than `error` because the client can act on it: the partial answer is on the
 * message row, and "continue from there" is a thing a reader wants and a plain failure cannot offer.
 */
export async function recoverInterruptedRuns(): Promise<number> {
  const cutoff = new Date(Date.now() - HEARTBEAT_STALE_MS);
  const { count } = await prisma.conversationRun.updateMany({
    where: {
      status: "running",
      // A row with no heartbeat predates this column, so it has no live owner by definition.
      OR: [{ heartbeatAt: null }, { heartbeatAt: { lt: cutoff } }],
    },
    data: {
      status: "interrupted",
      error: "The gateway stopped before this answer finished.",
      finishedAt: new Date(),
    },
  });
  if (count > 0) logger.warn(`Marked ${count} interrupted conversation run(s) - they can be continued.`);
  return count;
}

/** Exported for the message-shape test: the client's transcript type, not a new one. */
export type { Message };
