import { Hono } from "hono";
import { z } from "zod";
import { authMiddleware } from "../middleware/auth.js";
import { requirePermission } from "../middleware/roles.js";
import { prisma } from "../services/prisma.js";
import { callerOf } from "../middleware/protocol-auth.js";
import { providerService } from "../services/provider.js";
import { loadRequestBody } from "../services/request-replay.js";
import { auditFrom } from "../services/audit.js";
import { isGatewayPolicyError } from "../services/policy-error.js";

/**
 * Replay a logged request (T3-1).
 *
 * The request log stops being only a record: a failed call can be retried against
 * another model, and a cheap model's answer can be compared with an expensive one's,
 * without the caller having kept the prompt.
 *
 * ## Whose authority does a replay run with?
 *
 * The **dashboard user replaying it**, not the key that made the original call. That is
 * deliberate and is the safe direction: the replay is a new request made now, so it
 * costs money now, counts against the replayer's own budget and rate limits, and is
 * attributed to them in the log. Running it as the original key would let someone spend
 * another credential's allowance by replaying its history.
 *
 * ## What it does not do
 *
 * It does not replay the *destination*: the model is re-resolved through the current
 * routing, so a replay after an account was disabled goes wherever the gateway would
 * send that model today. That is the point of a replay - it asks "what happens now" -
 * and the alternative (pinning the original provider) would reproduce a failure rather
 * than test the fix.
 */
export const replayRoutes = new Hono();

replayRoutes.use("*", authMiddleware);

const replaySchema = z.object({
  /** Omit to replay against the original model. */
  model: z.string().min(1).max(200).optional(),
  /** Sampling override, for "the same prompt, but warmer". */
  temperature: z.number().min(0).max(2).optional(),
  maxTokens: z.number().int().min(1).max(200_000).optional(),
});

replayRoutes.post("/:id/replay", requirePermission("usage.view"), async (c) => {
  const userId = c.get("userId");
  const id = c.req.param("id") ?? "";

  /*
   * Scoped to the caller: the request log is per-user, and a replay reads the prompt
   * itself. Without this filter a guessed id would hand over another tenant's message
   * content, which is the most sensitive thing this API can return.
   */
  const original = await prisma.request.findFirst({ where: { id, userId } });
  if (!original) {
    return c.json({ success: false, error: { code: "NOT_FOUND", message: "Request not found" } }, 404);
  }

  const parsed = replaySchema.safeParse(await c.req.json().catch(() => ({})));
  if (!parsed.success) {
    return c.json(
      { success: false, error: { code: "INVALID_BODY", message: parsed.error.issues[0]?.message ?? "Invalid replay options" } },
      400,
    );
  }

  const stored = await loadRequestBody(id);
  if (!stored.ok) {
    // 409 rather than 404: the request exists, and the reason it cannot be replayed is
    // the interesting part.
    return c.json({ success: false, error: { code: "NOT_REPLAYABLE", message: stored.reason } }, 409);
  }

  const request = {
    ...stored.request,
    ...(parsed.data.model ? { model: parsed.data.model } : {}),
    ...(parsed.data.temperature !== undefined ? { temperature: parsed.data.temperature } : {}),
    ...(parsed.data.maxTokens !== undefined ? { maxTokens: parsed.data.maxTokens } : {}),
  };

  try {
    const response = await providerService.chat(callerOf(c), request);

    await auditFrom(c, {
      targetType: "request",
      targetId: id,
      targetLabel: `${request.model} replay`,
      action: "replay",
      changes: {
        model: { from: original.model, to: response.model },
        ...(parsed.data.temperature !== undefined ? { temperature: { from: null, to: parsed.data.temperature } } : {}),
      },
    });

    return c.json({
      success: true,
      data: {
        content: response.content,
        model: response.model,
        provider: response.provider,
        finishReason: response.finishReason,
        usage: response.usage,
        latencyMs: response.latencyMs,
        ...(response.toolCalls?.length ? { toolCalls: response.toolCalls } : {}),
        // Stated rather than hidden: a replay of a request with images is not the same
        // request, and the caller should know that before comparing the two answers.
        ...(stored.strippedParts > 0
          ? { note: `${stored.strippedParts} attachment part(s) were not stored, so this replay sent a placeholder instead.` }
          : {}),
      },
    });
  } catch (err) {
    if (isGatewayPolicyError(err)) {
      return c.json({ success: false, error: { code: err.code, message: err.message } }, err.status as 403);
    }
    const status = typeof (err as any)?.status === "number" ? (err as any).status : 502;
    return c.json(
      {
        success: false,
        error: {
          code: "REPLAY_FAILED",
          message: (err as any)?.cause?.message ?? (err as Error)?.message ?? "The replay failed",
        },
      },
      status < 400 ? 502 : (status as 400),
    );
  }
});

/** Whether a request can be replayed, so the UI can offer the button or explain. */
replayRoutes.get("/:id/replayable", requirePermission("usage.view"), async (c) => {
  const userId = c.get("userId");
  const id = c.req.param("id") ?? "";
  const original = await prisma.request.findFirst({ where: { id, userId }, select: { id: true, model: true, provider: true } });
  if (!original) return c.json({ success: false, error: { code: "NOT_FOUND", message: "Request not found" } }, 404);

  const stored = await loadRequestBody(id);
  return c.json({
    success: true,
    data: stored.ok
      ? { replayable: true, model: stored.request.model, modelUnchanged: stored.request.model === original.model, strippedParts: stored.strippedParts }
      : { replayable: false, reason: stored.reason },
  });
});
