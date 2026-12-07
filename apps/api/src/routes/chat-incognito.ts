/**
 * Incognito chat: one turn, and no record of WHAT was said.
 *
 * What it keeps is the meter: one `requests` row with the model, the provider, the token counts, the
 * cost, the status and the attribution. What it drops is everything a person typed or the model
 * answered - no conversation, no messages, so the transcript cannot be read back, searched or
 * exported later. That is the line the switch draws, and it is the useful one: a turn that also spent
 * the gateway's money without saying so cannot be metered, budgeted or reasoned about, and "no record
 * at all" is how incognito becomes `/v1` with the accounting switched off.
 *
 * So this route is deliberately NOT a second `/v1/chat/completions`. What it accepts is the
 * contract, and it is the narrowest thing that can still be a chat:
 *
 *  - **A dashboard JWT only.** A gateway key is refused, because a key exists to be pasted into
 *    other software and incognito exists for a person typing in this shell.
 *  - **A strict body.** `model`, `messages`, and the three tool switches (`webSearch`, `mcp`,
 *    `python`) plus the MCP server slugs. No attachments, `response_format`, or `stream` flag.
 *    Tools still execute against the gateway's configured search/MCP/sandbox services, so a private
 *    turn can send its text to those services even though no transcript is written. Unknown keys
 *    are a 400, not ignored - a silently dropped switch would look like a tool loop that never runs.
 *  - **Chat-surface models only.** The id must be one the chat picker offers (which is
 *    `buildModelCatalog({ surface: "chat" })`, so a model disabled for chat is refused here even
 *    though `/v1` still serves it). An alias is not in that catalogue, so it is not a way around it.
 *  - **Bounded.** `requireCaller` still enforces the per-user budget, the schedule and the
 *    per-key limits; `isGenerationPath` gives the request a global inflight slot; the output is
 *    capped at `MAX_OUTPUT_TOKENS`; and an in-process limiter bounds bursts of turns.
 *
 * What it does NOT do: personalization. No profile, no memories, no knowledge, no skills are read
 * into the prompt, and no memory is captured afterwards - reading a person's notes to answer a
 * question they asked in private mode is a surprise, not a feature, and capturing one would write
 * the message it was asked not to keep.
 */
import { Hono } from "hono";
import { z } from "zod";
import { RateLimiter } from "@waypoint/utils";
import { requireCaller, callerOf } from "../middleware/protocol-auth.js";
import { buildModelCatalog } from "../services/model-catalog.js";
import { guardedController } from "../services/stream-response.js";
import { providerService } from "../services/provider.js";

export const chatIncognitoRoutes = new Hono();

/**
 * Enough for a long answer, little enough that one turn cannot cost a fortune.
 *
 * Not a field on the request: the point of the cap is that the caller cannot raise it, and a
 * conversation is not a reason to let one person's incognito turn outspend their budget.
 */
const MAX_OUTPUT_TOKENS = 8_192;

/**
 * Turns per person per window, counted in memory.
 *
 * The spend cap is the real ceiling (an incognito turn writes its `requests` row, so it is budgeted
 * like any other); this only stops one client from filling the inflight pool with turns nobody can
 * budget in time. Process-local, so N replicas admit up to N x this - the same trade
 * `gateway-rate-limit.ts` documents, and the same reason.
 */
const incognitoLimiter = new RateLimiter({ windowMs: 60 * 60_000, maxRequests: 120 });

/**
 * The cap, lowered to what the model can actually answer.
 *
 * A blanket 8192 is a hard error on a small model - Groq's `allam-2-7b` answers 400 rather than
 * truncating - and one failure is enough to burn the whole fallback chain and surface as "all
 * providers exhausted", which reads as an outage. The catalogue's own output limit is the ceiling
 * the provider publishes, so a request never asks for more than the model offers.
 */
function outputCap(entry: { limit?: { output?: number }; max_output_tokens?: number; maxOutputTokens?: number }): number {
  const declared = entry.limit?.output ?? entry.max_output_tokens ?? entry.maxOutputTokens;
  return declared && declared > 0 ? Math.min(MAX_OUTPUT_TOKENS, declared) : MAX_OUTPUT_TOKENS;
}

/**
 * The body, and nothing but the body.
 *
 * `.strict()` is load-bearing: with an open object a caller could send an unsupported key, have it
 * silently dropped, and conclude that the feature is broken.
 */
const bodySchema = z
  .object({
    model: z.string().min(1).max(200),
    messages: z
      .array(
        z
          .object({
            role: z.enum(["user", "assistant"]),
            content: z.string().max(200_000),
          })
          .strict(),
      )
      .min(1)
      .max(200),
    webSearch: z.boolean().optional(),
    mcp: z.boolean().optional(),
    python: z.boolean().optional(),
    mcpServers: z.array(z.string().trim().min(1).max(120)).max(20).optional(),
  })
  .strict();

chatIncognitoRoutes.post("/incognito", requireCaller("openai"), async (c) => {
  /*
   * A gateway key is refused: a key is a credential for other software, and handing it an unlogged
   * generation path is exactly the `/v1` bypass this route exists not to be.
   */
  if (c.get("gatewayKeyId")) {
    return c.json(
      {
        success: false,
        error: { code: "FORBIDDEN", message: "Incognito chat is for the chat page, signed in as a person." },
      },
      403,
    );
  }

  const userId = c.get("userId") as string;
  const parsed = bodySchema.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) {
    return c.json(
      {
        success: false,
        error: {
          code: "VALIDATION_ERROR",
          message: "Incognito takes a model, plain messages and the tool switches.",
          details: parsed.error.issues.map((issue) => `${issue.path.join(".") || "body"}: ${issue.message}`),
        },
      },
      400,
    );
  }

  const { model, messages, webSearch, mcp, python, mcpServers } = parsed.data;

  // The chat surface, so the Models page's switches (and its per-surface scope) remain the one
  // place that decides what a person may pick here.
  const offered = (await buildModelCatalog({ surface: "chat" })).find((entry) => entry.id === model);
  if (!offered) {
    return c.json(
      {
        success: false,
        error: { code: "model_not_allowed", message: `${model} is not offered in chat.` },
      },
      403,
    );
  }

  const limit = incognitoLimiter.check(`incognito:${userId}`);
  if (!limit.allowed) {
    const retryAfterSeconds = Math.max(1, Math.ceil((limit.resetAt - Date.now()) / 1000));
    c.header("Retry-After", String(retryAfterSeconds));
    return c.json(
      {
        success: false,
        error: {
          code: "rate_limited",
          message: `Too many incognito turns. Try again in ${retryAfterSeconds}s.`,
        },
      },
      429,
    );
  }

  /*
   * `noLog` is deliberately NOT set: the usage row is what keeps an incognito turn inside a budget
   * and visible in Cost/Usage. It carries no message text, because a `requests` row never does - the
   * replay body table was removed, and the conversation tables are the only place prose is stored.
   * What stays empty is those: this route creates no conversation and appends no message.
   */
  const caller = callerOf(c);
  const signal = c.req.raw.signal;
  const encoder = new TextEncoder();
  const frame = (payload: unknown) => encoder.encode(`data: ${JSON.stringify(payload)}\n\n`);

  const body = new ReadableStream({
    async start(raw) {
      const controller = guardedController(raw, signal);
      try {
        for await (const event of providerService.chatStream(caller, {
          model,
          messages,
          maxTokens: outputCap(offered),
          webSearch: webSearch === true,
          mcp: mcp === true,
          python: python === true,
          ...(mcpServers?.length ? { mcpServers } : {}),
          signal,
        })) {
          /*
           * Reasoning is mapped, not folded into the text: a thinking model would otherwise show its
           * scratchpad as the answer. `done` and `usage` are dropped - there is nothing to log a
           * usage figure into, and the client already knows when the stream ended.
           */
          if (event.type === "text") controller.enqueue(frame({ type: "text", delta: event.delta }));
          else if (event.type === "reasoning") controller.enqueue(frame({ type: "reasoning", delta: event.delta }));
        }
        controller.enqueue(frame({ type: "done" }));
      } catch (err: any) {
        // Already committed a 200 and a stream, so the failure has to travel as a frame.
        controller.enqueue(frame({ type: "error", message: err?.message ?? "The answer could not be generated." }));
      } finally {
        try {
          raw.close();
        } catch {
          // The client may be gone; closing a cancelled stream throws and there is nothing to do.
        }
      }
    },
  });

  return c.body(body, 200, {
    "Content-Type": "text/event-stream",
    "Cache-Control": "no-cache",
    // Never `Connection`: it is hop-by-hop, and nginx reads it as the upstream hanging up.
    "X-Accel-Buffering": "no",
  });
});
