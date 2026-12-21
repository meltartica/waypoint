/**
 * Server-owned generation for the chat shell.
 *
 * One call starts a turn: the user's message is appended and the answer begins, owned by
 * the API process rather than the tab. `GET .../active` is what a reloading client asks to
 * find a run still in flight, and `GET .../:runId` is the poll.
 *
 * Mounted at `/conversations` BEFORE the conversation router, so `/…/runs/active` cannot be
 * read as a conversation id. Order is load-bearing here for the same reason it is in
 * `mcp-detail.ts`.
 */
import { Hono } from "hono";
import { z } from "zod";
import type { ChatRequest, Message } from "@waypoint/types";
import { authMiddleware } from "../middleware/auth.js";
import { prisma } from "../services/prisma.js";
import { callerOf } from "../middleware/protocol-auth.js";
import { cancelConversationRun, startConversationRun } from "../services/conversation-run.js";
import { activeRunFor, getRun } from "../services/conversation-run-read.js";
import { subscribeToRun } from "../services/conversation-run-live.js";
import { DOCUMENT_INSTRUCTION } from "../services/document-tool.js";
import { modelTakesTools } from "../services/model-capabilities.js";
import { lastUserText, personalPrompt } from "../services/prompt-personalization.js";

export const conversationRunRoutes = new Hono();

conversationRunRoutes.use("*", authMiddleware);

/**
 * The request this run will make.
 *
 * A deliberate SUBSET of `/v1/chat/completions`: everything the chat shell can set, and
 * nothing else. Unknown keys are ignored rather than rejected so a newer client cannot be
 * locked out by an older gateway - the run is our own transport, not a public protocol.
 */
const runSchema = z.object({
  request: z.object({
    model: z.string().min(1),
    messages: z
      .array(
        z.object({
          role: z.enum(["system", "user", "assistant", "tool"]),
          content: z.any(),
          toolCalls: z.unknown().optional(),
          toolCallId: z.string().optional(),
          name: z.string().optional(),
        }),
      )
      .min(1, "A run needs at least the user's message"),
    temperature: z.number().min(0).max(2).optional(),
    maxTokens: z.number().int().positive().max(200_000).optional(),
    systemPrompt: z.string().max(8000).optional(),
    webSearch: z.boolean().optional(),
    python: z.boolean().optional(),
    mcp: z.boolean().optional(),
    mcpServers: z.array(z.string()).optional(),
    thinking: z.string().optional(),
  }),
  /** Attachment SUMMARIES only; the bytes never reach this route. */
  attachments: z.array(z.object({ name: z.string(), size: z.number() })).optional(),
  /**
   * Default true: the last message in `request.messages` is appended to the transcript.
   * Regenerate sends false, because its prompt is already saved and appending it again
   * would file the same question twice.
   */
  appendUser: z.boolean().optional(),
});

conversationRunRoutes.post("/:id/runs", async (c) => {
  const userId = c.get("userId") as string;
  const id = c.req.param("id") as string;

  const parsed = runSchema.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) {
    return c.json(
      { success: false, error: { code: "VALIDATION_ERROR", message: parsed.error.message } },
      400,
    );
  }

  const conversation = await prisma.conversation.findFirst({
    where: { id, userId },
    select: { id: true, title: true, _count: { select: { messages: true } } },
  });
  if (!conversation) {
    return c.json({ success: false, error: { code: "NOT_FOUND", message: "Conversation not found." } }, 404);
  }

  /*
   * The user's turn is appended HERE rather than by a second call from the client, so a
   * reload between "send" and "the answer started" cannot leave a prompt with no reply
   * pending. The last message in the array is the one being sent; everything before it is
   * history that the conversation already holds.
   */
  const messages = parsed.data.request.messages as unknown as Message[];
  const last = messages[messages.length - 1];
  const promptRow =
    parsed.data.appendUser !== false && last?.role === "user"
      ? await prisma.conversationMessage.create({
          data: {
            conversationId: id,
            role: "user",
            content: typeof last.content === "string" ? last.content : "",
            ...(parsed.data.attachments?.length ? { attachments: parsed.data.attachments as never } : {}),
          },
          select: { id: true },
        })
      : null;

  const takesTools = await modelTakesTools(parsed.data.request.model);
  /*
   * The chat shell is a protocol surface too, so it gets the same personalization
   * (profile, memories, knowledge, skills and quick answers) as `/v1/chat/completions`.
   * Moving generation to the server originally skipped this, which left every
   * installed plugin skill out of chat turns.
   */
  const personal = await personalPrompt(userId, lastUserText(messages), { personalize: true });
  const systemMessages: Message[] = [];
  if (personal.system) systemMessages.push({ role: "system", content: personal.system });
  if (takesTools) systemMessages.push({ role: "system", content: DOCUMENT_INSTRUCTION });

  const { runId, messageId } = await startConversationRun({
    caller: callerOf(c),
    userId,
    conversationId: id,
    /*
     * `conversationId` is not part of the public chat contract: it is what lets the `remember` tool
     * attribute (and cap) a saved memory to the thread it came from.
     *
     * `documents: true` is not a client flag here. The chat shell is where a person asks for a letter
     * and expects a file, so the capability belongs to the surface rather than to a toggle - and the
     * answer's own download card is how it comes back (`services/document-tool.ts`).
     */
    request: {
      ...parsed.data.request,
      /*
       * The document instruction leads the conversation - but only for a model that can take tools, and
       * that is not a detail: told about `create_document` a model which cannot emit a tool call
       * IMITATES one in prose (`<create_document title="…">`), which lands in the bubble and in the
       * export. With the tool withheld and nothing said about it, the same model writes the document
       * itself, and the reply's Download button renders the file.
       */
      messages: [...systemMessages, ...messages],
      conversationId: id,
      documents: true,
    } as unknown as ChatRequest,
  });

  return c.json(
    {
      success: true,
      data: { runId, messageId, userMessageId: promptRow?.id ?? null },
    },
    202,
  );
});

/** The run still in flight for this conversation, or null. What a reload asks first. */
conversationRunRoutes.get("/:id/runs/active", async (c) => {
  const userId = c.get("userId") as string;
  const id = c.req.param("id") as string;

  const conversation = await prisma.conversation.findFirst({ where: { id, userId }, select: { id: true } });
  if (!conversation) {
    return c.json({ success: false, error: { code: "NOT_FOUND", message: "Conversation not found." } }, 404);
  }
  return c.json({ success: true, data: await activeRunFor(id) });
});

/** The poll: status plus the message as it currently stands. */
conversationRunRoutes.get("/:id/runs/:runId", async (c) => {
  const userId = c.get("userId") as string;
  const run = await getRun(c.req.param("runId") as string, userId);
  if (!run || run.conversationId !== (c.req.param("id") as string)) {
    return c.json({ success: false, error: { code: "NOT_FOUND", message: "Run not found." } }, 404);
  }
  return c.json({ success: true, data: run });
});

/**
 * The live stream: the same snapshot the poll returns, pushed as the model works.
 * Live snapshots come from the process running the turn; if another replica owns
 * it (no local events) the loop falls back to reading the persisted row.
 */
conversationRunRoutes.get("/:id/runs/:runId/stream", async (c) => {
  const userId = c.get("userId") as string;
  const runId = c.req.param("runId") as string;
  const run = await getRun(runId, userId);
  if (!run || run.conversationId !== (c.req.param("id") as string)) {
    return c.json({ success: false, error: { code: "NOT_FOUND", message: "Run not found." } }, 404);
  }
  const encoder = new TextEncoder();
  let cleanup = () => {};
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      let closed = false;
      let lastSent = "";
      let sawLive = false;
      const finish = () => {
        if (closed) return;
        closed = true;
        cleanup();
        try {
          controller.close();
        } catch {}
      };
      const send = (snapshot: unknown) => {
        if (closed) return;
        let frame: string;
        try {
          frame = JSON.stringify(snapshot);
        } catch {
          return;
        }
        if (frame === lastSent) return;
        lastSent = frame;
        try {
          controller.enqueue(encoder.encode(`data: ${frame}\n\n`));
        } catch {
          finish();
          return;
        }
        if ((snapshot as { status?: string }).status !== "running") finish();
      };
      const unsubscribe = subscribeToRun(runId, (snapshot) => {
        sawLive = true;
        send(snapshot);
      });
      const poll = setInterval(async () => {
        if (closed || sawLive) return;
        const latest = await getRun(runId, userId).catch(() => null);
        if (latest) send(latest);
      }, 250);
      const onAbort = () => finish();
      cleanup = () => {
        clearInterval(poll);
        unsubscribe();
        c.req.raw.signal.removeEventListener("abort", onAbort);
      };
      c.req.raw.signal.addEventListener("abort", onAbort);
      send(run);
    },
    cancel() {
      cleanup();
    },
  });
  return new Response(stream, {
    headers: {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache",
      "X-Accel-Buffering": "no",
    },
  });
});

/**
 * Stop a run.
 *
 * Answers 200 whether or not this process holds the generator: from the caller's point of
 * view "it is not running any more" is the same fact, and a 404 would make a client retry
 * a cancel that already worked.
 */
conversationRunRoutes.post("/:id/runs/:runId/cancel", async (c) => {
  const userId = c.get("userId") as string;
  const run = await getRun(c.req.param("runId") as string, userId);
  if (!run || run.conversationId !== (c.req.param("id") as string)) {
    return c.json({ success: false, error: { code: "NOT_FOUND", message: "Run not found." } }, 404);
  }
  const cancelled = cancelConversationRun(run.id);
  if (!cancelled && run.status === "running") {
    // Started by another replica: mark it so the client stops polling.
    await prisma.conversationRun.update({
      where: { id: run.id },
      data: { status: "cancelled", finishedAt: new Date() },
    });
  }
  return c.json({ success: true, data: { cancelled: true } });
});
