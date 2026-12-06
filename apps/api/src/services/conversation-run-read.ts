/**
 * Reading a run's state back out.
 *
 * Split from `conversation-run.ts` for the file budget, and it happens to be the honest seam:
 * that file OWNS a run (it starts it, streams into it, writes the transcript, decides when it is
 * over), while this one only answers questions about it for a client that is polling or
 * resuming. Nothing here mutates.
 */
import { prisma } from "./prisma.js";

/** A run's state, as a polling or resuming client needs it. */
export async function getRun(runId: string, userId: string) {
  const run = await prisma.conversationRun.findFirst({ where: { id: runId, userId } });
  if (!run) return null;
  const message = await prisma.conversationMessage.findUnique({
    where: { id: run.messageId },
    // The footer's measurements ride along: a client that polls for the answer needs the
    // same fields a reload would read from the transcript.
    select: {
      id: true,
      content: true,
      segments: true,
      provider: true,
      model: true,
      tokens: true,
      outputTokens: true,
      latencyMs: true,
      ttftMs: true,
      createdAt: true,
    },
  });
  return { ...run, message };
}

/** Convenience for the transcript: the newest run still going, if any. */
export async function activeRunFor(conversationId: string) {
  return prisma.conversationRun.findFirst({
    where: { conversationId, status: "running" },
    orderBy: { createdAt: "desc" },
    select: { id: true, status: true, messageId: true, createdAt: true },
  });
}

