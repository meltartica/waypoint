/**
 * Scheduled tasks: a saved prompt the gateway runs on a cron schedule.
 *
 * The stored row is the schedule plus the prompt, not a queue entry. The work
 * a scheduled task does is always the same shape ("run this prompt, keep the
 * answer"), so a queue would add a second thing to keep in sync with the first
 * for no new capability. `lastRunAt` / `nextRunAt` / `lastStatus` answer "did
 * it run, and did it work" without scanning request logs.
 *
 * Every read and every write is scoped by `userId` in the `where` itself. The
 * scheduler path is the exception and is explicit about it: `dueTasks()` is a
 * cross-user query because a scheduler is not acting as anyone.
 */

import { Hono } from "hono";
import { z } from "zod";
import { prisma } from "../services/prisma.js";
import { authMiddleware } from "../middleware/auth.js";
import { decrypt, decryptSafe, encrypt, encryptionAvailable } from "../services/personal-crypto.js";
import { cronError, describeCron, nextCronTime } from "../services/cron.js";

export const scheduledTaskRoutes = new Hono();
scheduledTaskRoutes.use("*", authMiddleware);

const MAX_NAME = 200;
const MAX_PROMPT = 20_000;
const DEFAULT_SCHEDULE = "0 9 * * *";

const taskSchema = z.object({
  name: z.string().trim().min(1, "Name the task.").max(MAX_NAME),
  prompt: z.string().trim().min(1, "Write the prompt this task should run.").max(MAX_PROMPT),
  schedule: z.string().trim().min(1, "Set a schedule."),
  provider: z.string().trim().max(100).nullable().optional(),
  model: z.string().trim().max(200).nullable().optional(),
  enabled: z.boolean().optional(),
});

const patchSchema = taskSchema.partial().refine(
  (v) =>
    v.name !== undefined ||
    v.prompt !== undefined ||
    v.schedule !== undefined ||
    v.provider !== undefined ||
    v.model !== undefined ||
    v.enabled !== undefined,
  { message: "Nothing to update." },
);

/**
 * A row as the dashboard sees it. The prompt is decrypted: the owner is the
 * only reader of this shape, and an edit form that cannot show what it edits
 * is not an edit form.
 */
function shape(row: {
  id: string;
  name: string;
  prompt: string;
  schedule: string;
  provider: string | null;
  model: string | null;
  enabled: boolean;
  lastRunAt: Date | null;
  nextRunAt: Date | null;
  lastStatus: string | null;
  lastError: string | null;
  lastOutput: string | null;
  runCount: number;
  failureCount: number;
  createdAt: Date;
  updatedAt: Date;
}) {
  return {
    id: row.id,
    name: row.name,
    prompt: decryptSafe(row.prompt) ?? "",
    schedule: row.schedule,
    scheduleLabel: describeCron(row.schedule),
    provider: row.provider,
    model: row.model,
    enabled: row.enabled,
    lastRunAt: row.lastRunAt,
    nextRunAt: row.nextRunAt,
    lastStatus: row.lastStatus,
    lastError: row.lastError,
    lastOutput: row.lastOutput,
    runCount: row.runCount,
    failureCount: row.failureCount,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

/** GET / — every task this user owns, soonest to run first. */
scheduledTaskRoutes.get("/", async (c) => {
  const userId = c.get("userId") as string;

  const rows = await prisma.scheduledTask.findMany({
    where: { userId },
    orderBy: [{ enabled: "desc" }, { nextRunAt: "asc" }, { createdAt: "desc" }],
    take: 500,
  });

  return c.json({
    success: true,
    data: {
      tasks: rows.map(shape),
      encryptionAvailable: encryptionAvailable(),
      defaultSchedule: DEFAULT_SCHEDULE,
    },
  });
});

/** POST / — create a task; `nextRunAt` is computed up front so the list can show it. */
scheduledTaskRoutes.post("/", async (c) => {
  const userId = c.get("userId") as string;

  if (!encryptionAvailable()) {
    return c.json(
      {
        success: false,
        error: {
          code: "ENCRYPTION_UNAVAILABLE",
          message:
            "Scheduled tasks cannot be saved: the server has no PERSONALIZATION_KEY set. Ask the operator to configure one.",
        },
      },
      503,
    );
  }

  const parsed = taskSchema.safeParse(await c.req.json().catch(() => ({})));
  if (!parsed.success) {
    return c.json(
      { success: false, error: { code: "VALIDATION_ERROR", message: parsed.error.message } },
      400,
    );
  }

  const scheduleError = cronError(parsed.data.schedule);
  if (scheduleError) {
    return c.json({ success: false, error: { code: "INVALID_SCHEDULE", message: scheduleError } }, 400);
  }

  const next = nextCronTime(parsed.data.schedule);

  const row = await prisma.scheduledTask.create({
    data: {
      userId,
      name: parsed.data.name,
      prompt: encrypt(parsed.data.prompt) as string,
      schedule: parsed.data.schedule,
      provider: parsed.data.provider ?? null,
      model: parsed.data.model ?? null,
      enabled: parsed.data.enabled ?? true,
      nextRunAt: next,
    },
  });

  return c.json({ success: true, data: shape(row) }, 201);
});

/** PATCH /:id — edit a task; a schedule change recomputes the next run. */
scheduledTaskRoutes.patch("/:id", async (c) => {
  const userId = c.get("userId") as string;
  const id = c.req.param("id");

  const existing = await prisma.scheduledTask.findFirst({ where: { id, userId } });
  if (!existing) {
    return c.json(
      { success: false, error: { code: "NOT_FOUND", message: "Scheduled task not found." } },
      404,
    );
  }

  const parsed = patchSchema.safeParse(await c.req.json().catch(() => ({})));
  if (!parsed.success) {
    return c.json(
      { success: false, error: { code: "VALIDATION_ERROR", message: parsed.error.message } },
      400,
    );
  }

  if (parsed.data.schedule !== undefined) {
    const scheduleError = cronError(parsed.data.schedule);
    if (scheduleError) {
      return c.json(
        { success: false, error: { code: "INVALID_SCHEDULE", message: scheduleError } },
        400,
      );
    }
  }

  if (parsed.data.prompt !== undefined && !encryptionAvailable()) {
    return c.json(
      {
        success: false,
        error: {
          code: "ENCRYPTION_UNAVAILABLE",
          message: "The prompt cannot be saved: the server has no PERSONALIZATION_KEY set.",
        },
      },
      503,
    );
  }

  // Re-enabling, or moving the schedule, has to recompute the next run or the
  // task would sit with a time in the past until the scheduler next swept it.
  const schedule = parsed.data.schedule ?? existing.schedule;
  const enabled = parsed.data.enabled ?? existing.enabled;
  const needsNext =
    parsed.data.schedule !== undefined ||
    (parsed.data.enabled !== undefined && parsed.data.enabled !== existing.enabled);

  const next = needsNext ? (enabled ? nextCronTime(schedule) : null) : undefined;

  // updateMany so the ownership filter applies to the WRITE itself; a plain
  // update by id would let a guessed id edit someone else's task.
  const result = await prisma.scheduledTask.updateMany({
    where: { id, userId },
    data: {
      ...(parsed.data.name !== undefined ? { name: parsed.data.name } : {}),
      ...(parsed.data.prompt !== undefined ? { prompt: encrypt(parsed.data.prompt) as string } : {}),
      ...(parsed.data.schedule !== undefined ? { schedule: parsed.data.schedule } : {}),
      ...(parsed.data.provider !== undefined ? { provider: parsed.data.provider } : {}),
      ...(parsed.data.model !== undefined ? { model: parsed.data.model } : {}),
      ...(parsed.data.enabled !== undefined ? { enabled: parsed.data.enabled } : {}),
      ...(next !== undefined ? { nextRunAt: next } : {}),
    },
  });

  if (result.count === 0) {
    return c.json(
      { success: false, error: { code: "NOT_FOUND", message: "Scheduled task not found." } },
      404,
    );
  }

  const row = await prisma.scheduledTask.findFirst({ where: { id, userId } });
  return c.json({ success: true, data: row ? shape(row) : null });
});

/** DELETE /:id */
scheduledTaskRoutes.delete("/:id", async (c) => {
  const userId = c.get("userId") as string;
  const id = c.req.param("id");

  const result = await prisma.scheduledTask.deleteMany({ where: { id, userId } });
  if (result.count === 0) {
    return c.json(
      { success: false, error: { code: "NOT_FOUND", message: "Scheduled task not found." } },
      404,
    );
  }

  return c.json({ success: true, data: { deleted: true } });
});

/**
 * Note a run against a task, so the dashboard can show what happened without
 * reading request logs.
 */
export async function recordTaskRun(
  id: string,
  outcome: { status: "success" | "failed"; output?: string | null; error?: string | null },
): Promise<void> {
  const existing = await prisma.scheduledTask.findUnique({ where: { id }, select: { schedule: true, enabled: true, runCount: true, failureCount: true } });
  if (!existing) return;

  const next = existing.enabled ? nextCronTime(existing.schedule) : null;

  await prisma.scheduledTask.updateMany({
    where: { id },
    data: {
      lastRunAt: new Date(),
      nextRunAt: next,
      lastStatus: outcome.status,
      lastError: outcome.status === "failed" ? (outcome.error ?? "The run failed.") : null,
      lastOutput: outcome.output ?? null,
      runCount: existing.runCount + 1,
      ...(outcome.status === "failed" ? { failureCount: existing.failureCount + 1 } : {}),
    },
  });
}

/**
 * Tasks that are due now, across every user.
 *
 * This is the one query in the file that is not scoped to a user, and it is
 * deliberately named as a scheduler function: the scheduler is not acting as
 * anyone. It returns only what a run needs, with the prompt still encrypted so
 * the caller has to go through `decrypt` to use it.
 */
export async function dueTasks(now: Date = new Date()) {
  return prisma.scheduledTask.findMany({
    where: { enabled: true, nextRunAt: { lte: now } },
    orderBy: { nextRunAt: "asc" },
    take: 50,
    select: {
      id: true,
      userId: true,
      name: true,
      prompt: true,
      provider: true,
      model: true,
      schedule: true,
    },
  });
}

/** Decrypt a due task's prompt for execution. Returns null when unreadable. */
export function taskPrompt(task: { prompt: string }): string | null {
  try {
    return decrypt(task.prompt);
  } catch {
    return null;
  }
}

/**
 * The skill the assistant can read to learn how to create tasks for the user.
 *
 * Kept in code rather than seeded into the skills table: it is part of the
 * product, not part of anyone's account, and a copy per user would be a copy
 * to keep in sync.
 */
export const SCHEDULE_SKILL = `---
name: scheduled-tasks
description: Create and manage recurring tasks the gateway runs on the user's behalf.
---

# Scheduled tasks

A scheduled task is a saved prompt plus a cron schedule. When the time comes,
the gateway runs that prompt with no one watching and keeps the answer.

## When to use this

Use it when the user asks for something to happen repeatedly or later:
"every morning", "each Monday", "in an hour", "check this daily".

## How to create one

Two things are needed: what to run, and when.

**The prompt.** Write it as a complete instruction, not a fragment. When the
task runs there is no conversation to read it in, so "summarise it" would have
nothing to summarise. Say what to look at and what to produce, for example:
"List the releases published in the last 24 hours for the repositories in my
watch list, with a one-line summary each."

**The schedule.** Five fields, in order:
\`minute hour day-of-month month day-of-week\`

| Want | Write |
| --- | --- |
| Every day at 9am | \`0 9 * * *\` |
| Every weekday at 8:30am | \`30 8 * * 1-5\` |
| Every hour on the hour | \`0 * * * *\` |
| Every 15 minutes | \`*/15 * * * *\` |
| Mondays at noon | \`0 12 * * 1\` |
| The 1st of each month at 7am | \`0 7 1 * *\` |

Day of week is 0 to 6 with 0 for Sunday (7 also works for Sunday). When both
day-of-month and day-of-week are set, they are an OR: \`0 9 1 * 1\` runs on the
1st and on every Monday.

## Rules

- Confirm the schedule back to the user in plain words ("every weekday at
  8:30am") before creating the task, because a wrong cron expression fails
  quietly.
- Do not schedule a task that sends anything to another person.
- A task that runs too often costs real money. Anything more frequent than
  every 15 minutes should be questioned before it is created.
- If the user is unsure of the time zone, say that schedules use the gateway's
  time zone rather than guessing theirs.
`;

export { describeCron };
