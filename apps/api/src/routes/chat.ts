import { Hono } from "hono";
import { z } from "zod";
import type { ContentPart, Message, MessageContent } from "@waypoint/types";
import { contentToText } from "@waypoint/types";
import { requireCaller, callerOf, protocolError } from "../middleware/protocol-auth.js";
import { may } from "../middleware/roles.js";
import { providerService } from "../services/provider.js";
import { guardedController } from "../services/stream-response.js";
import { isGatewayPolicyError } from "../services/policy-error.js";
import { prisma } from "../services/prisma.js";
import { ingestAll } from "../services/attachments.js";
import { describeImage, modelCapabilities, textPromptFor, type AttachmentPlan } from "../services/attachment-plan.js";
import {
  lastUserText,
  personalPrompt,
} from "../services/prompt-personalization.js";
import { recordQuickAnswerUse } from "../services/quick-answer-match.js";
import { TokenCounter } from "@waypoint/adapters";
import { WEB_SEARCH_TOOL } from "../services/web-search.js";
import { PYTHON_TOOL } from "../services/python-sandbox.js";
import { loadMcpContext } from "../services/mcp-agent.js";

export const chatRoutes = new Hono();

/**
 * Ask a vision-capable model to describe an image.
 *
 * Picks its own account rather than reusing the request's, because the whole
 * point is that the requested model CANNOT see images. Goes through the adapter
 * directly (`testAccount`'s pattern) so this support call does not write a
 * `requests` row — it is gateway overhead, not the user's usage, and billing it
 * to their quota would misreport both.
 *
 * Throws nothing: a failed description is handled by the caller as a skipped
 * attachment, because losing an image must never cost the whole reply.
 */
async function callVisionModel(args: {
  provider: string;
  model: string;
  messages: any[];
  signal?: AbortSignal;
}): Promise<{ text: string }> {
  const account = await prisma.account.findFirst({
    where: { provider: args.provider, active: true },
  });
  if (!account) throw new Error(`no active account for ${args.provider}`);

  // `complete` records nothing, so the gateway's own support call never appears
  // as the user's traffic and never spends their quota. The signal IS forwarded,
  // so cancelling the request also cancels this call.
  const result = await providerService.complete(account, args.model, {
    messages: args.messages,
    signal: args.signal,
  } as any);
  return { text: result.content ?? "" };
}

/**
 * Find a model that accepts images, for describing an attachment.
 *
 * Returns null when nothing in the catalog advertises image input — in which
 * case a text-only model gets a "skipped" notice rather than a silent omission.
 */
async function findVisionModel(): Promise<{ provider: string; model: string } | null> {
  const rows = await prisma.modelPrice.findMany({
    where: { config: { not: undefined } },
    select: { provider: true, model: true, config: true },
    take: 500,
  });

  for (const row of rows) {
    const input = (row.config as any)?.modalities?.input ?? [];
    if (!Array.isArray(input) || !input.includes("image")) continue;

    // Only pick one we can actually call.
    const account = await prisma.account.findFirst({
      where: { provider: row.provider, active: true },
      select: { id: true },
    });
    if (account) return { provider: row.provider, model: row.model };
  }
  return null;
}

/**
 * Can any provider that lists this model accept images?
 *
 * Asked before routing, because the request's SHAPE depends on the answer. The
 * catalog's `modalities.input` is the source of truth, and an unknown model is
 * treated as image-capable: the router will reject a model it cannot serve
 * anyway, so guessing "no" would only add a pointless vision call to every image
 * sent to a model the catalog has not seen yet.
 */
async function anyProviderAcceptsImages(model: string): Promise<boolean> {
  const candidates = await prisma.account.findMany({
    where: { active: true },
    select: { provider: true, models: true },
  });

  const providers = [
    ...new Set(
      candidates
        .filter((a) => Array.isArray(a.models) && (a.models as string[]).includes(model))
        .map((a) => a.provider),
    ),
  ];

  if (providers.length === 0) return true;

  for (const provider of providers) {
    const caps = await modelCapabilities(provider, model);
    if (caps.acceptsImages) return true;
  }
  return false;
}

/**
 * Turn a raw request into normalized messages, resolving attachments for the
 * target model.
 *
 * Kept out of the route body because it is the one place where a client's wire
 * format (OpenAI content parts), the gateway's internals (`ContentPart[]`) and a
 * model's capabilities all meet, and mixing that into the handler made the
 * routing code unreadable.
 */
async function buildMessages(
  incoming: {
    role: "system" | "user" | "assistant" | "tool";
    content?: string | null | { type: string; text?: string; image_url?: { url: string } }[];
    tool_call_id?: string;
    tool_calls?: { id: string; function: { name: string; arguments: string } }[];
  }[],
  attachments: { name: string; data: string }[] | undefined,
  model: string,
  /** Forwarded to any vision support call, so a cancelled request cancels it. */
  signal?: AbortSignal,
): Promise<Message[]> {
  /*
   * Attachments arrive on the LAST user turn — they are part of the message being
   * sent, not of the conversation. Their extracted content is prepended to that
   * turn's text so the model reads the documents before the question about them.
   */
  let attachmentBlock = "";
  /** Resolved at most once per request — see the describe loop below. */
  let visionModelCache: { provider: string; model: string } | null | undefined;
  if (attachments?.length) {
    const files = attachments.map((a) => ({
      name: a.name,
      // A malformed base64 string would throw deep inside a parser; catch it here
      // where the filename is still known and the error can name it.
      buffer: Buffer.from(a.data, "base64"),
    }));

    const { attachments: ingested, errors } = await ingestAll(files);
    if (errors.length) {
      // Attachment failures are reported to the CLIENT, not swallowed: sending a
      // request the user thinks carried a file, but did not, is the worst outcome.
      throw new Error(errors.join(" "));
    }

    /*
     * Which providers could serve this model? A model id is not unique across
     * providers (`gpt-6-luna` routes through both opencode_go and
     * github_copilot), and routing has not happened yet, so the safest question
     * is "can ANY provider that lists this model accept images?".
     *
     * That is deliberately optimistic. If any candidate accepts images we send
     * them natively; if NONE does, the image is described instead. Assuming the
     * pessimistic case when a capable provider exists would pay for a vision call
     * on every image for no reason, and assuming optimistic when none exist is
     * caught by the router's own rejection — which is reported to the caller.
     */
    const acceptsImages = await anyProviderAcceptsImages(model);
    const plans: AttachmentPlan[] = ingested.map((attachment) => {
      if (attachment.kind !== "image") return { attachment, delivery: "text" as const };

      if (acceptsImages) return { attachment, delivery: "native" as const };

      /*
       * No candidate can see images. Rather than dropping it — which makes the
       * model answer as if nothing was attached — it is described by a
       * vision-capable model and the description travels as text.
       */
      return {
        attachment,
        delivery: "describe" as const,
        reason: "no model for this request accepts images",
      };
    });

    attachmentBlock = textPromptFor(plans);

    /*
     * Describe any images the target cannot see.
     *
     * `textPromptFor` renders a description only when one exists, so an image
     * planned as `describe` but never resolved would be quietly absent from the
     * prompt — the model would answer as if nothing were attached, which is the
     * exact failure this fallback exists to prevent. Run sequentially: each is a
     * billed provider call, and fanning out on a 10-image request would spike
     * cost and rate limits for no latency benefit the user can perceive.
     */
    for (const plan of plans) {
      if (plan.delivery !== "describe" || !plan.attachment.dataBase64) continue;

      // Resolved lazily and once: most messages carry no image, so this lookup
      // must not run on the common path.
      const vision = visionModelCache ?? (visionModelCache = await findVisionModel());
      plan.description = vision
        ? ((await describeImage(
            plan.attachment.dataBase64,
            plan.attachment.mimeType,
            vision,
            callVisionModel,
            signal,
          )) ?? undefined)
        : undefined;

      if (!plan.description) {
        // Say so rather than sending a silently empty block.
        plan.delivery = "skipped";
        plan.reason = vision
          ? "could not be described"
          : "no vision-capable model is configured";
      }
    }
    attachmentBlock = textPromptFor(plans);
  }

  const messages: Message[] = [];
  const lastUserIndex = (() => {
    for (let i = incoming.length - 1; i >= 0; i--) if (incoming[i].role === "user") return i;
    return -1;
  })();

  for (let i = 0; i < incoming.length; i++) {
    const m = incoming[i];

    // Normalize OpenAI content parts into internal parts.
    let content: MessageContent = "";
    if (typeof m.content === "string") {
      content = m.content;
    } else if (Array.isArray(m.content)) {
      const parts: ContentPart[] = [];
      for (const p of m.content) {
        if (p.type === "text" && typeof p.text === "string") {
          parts.push({ type: "text", text: p.text });
        } else if (p.type === "image_url" && p.image_url?.url) {
          // `data:<mime>;base64,<payload>`
          const match = p.image_url.url.match(/^data:([^;]+);base64,(.+)$/);
          if (match) parts.push({ type: "image", mimeType: match[1], data: match[2] });
        }
      }
      content = parts.length ? parts : "";
    }

    // Fold the attachment block into the final user turn.
    if (i === lastUserIndex && attachmentBlock) {
      const existing = contentToText(content);
      content = existing ? `${attachmentBlock}\n\n${existing}` : attachmentBlock;
    }

    messages.push({
      role: m.role,
      content,
      ...(m.tool_call_id ? { toolCallId: m.tool_call_id } : {}),
      ...(m.tool_calls?.length
        ? {
            toolCalls: m.tool_calls.map((c) => ({
              id: c.id,
              name: c.function.name,
              arguments: c.function.arguments,
            })),
          }
        : {}),
    });
  }

  return messages;
}

/*
 * OpenAI-compatible chat completions endpoint
 * POST /v1/chat/completions
 *
 * Authenticated with `requireCaller("openai")`, NOT the dashboard's JWT-only
 * `authMiddleware`.
 *
 * This is the surface a coding agent points at, and a `GatewayKey` is the
 * credential built for exactly that — it is what `POST /v1/gateway-keys` issues
 * and what the API-keys page calls "client authentication". With the JWT
 * middleware, no API key could reach this route at all: every client got
 * `INVALID_TOKEN`, and the key-implied MCP default could never fire here.
 *
 * `requireCaller` accepts a gateway key OR a dashboard JWT, so the dashboard's
 * own calls are unaffected. It also resolves the caller's role permissions, which
 * the `mcp.invoke` check below depends on.
 */
/**
 * What the NEXT message will cost in prompt tokens, split by source.
 *
 * The composer's context panel needs three numbers it cannot compute itself:
 * the personalization system prompt (assembled server-side from the caller's
 * memories, knowledge, skills and quick answers), the tool definitions the
 * request will advertise, and the model's window. The transcript's own message
 * tokens are the client's to add.
 *
 * `?tools=web_search,python&mcp=1` mirrors the composer's toggles, so the number
 * matches the request that is about to be sent rather than a worst case.
 */
chatRoutes.get("/chat/context", requireCaller("openai"), async (c) => {
  const userId = c.get("userId") as string;
  const requested = (c.req.query("tools") ?? "").split(",").filter(Boolean);
  const wantsMcp = c.req.query("mcp") === "1";
  const counter = new TokenCounter();

  const personal = await personalPrompt(userId, "", { personalize: true });
  const systemPromptTokens = personal.system ? counter.countTokens(personal.system) : 0;

  const definitions: unknown[] = [];
  if (requested.includes("web_search")) definitions.push(WEB_SEARCH_TOOL);
  if (requested.includes("python")) definitions.push(PYTHON_TOOL);
  if (wantsMcp) {
    const ctx = await loadMcpContext(true);
    for (const tool of ctx?.tools ?? []) {
      definitions.push({ name: tool.name, description: tool.description, parameters: tool.inputSchema });
    }
  }
  const toolTokens = definitions.length > 0 ? counter.countTokens(JSON.stringify(definitions)) : 0;

  return c.json({ success: true, data: { systemPromptTokens, toolTokens } });
});

chatRoutes.post("/chat/completions", requireCaller("openai"), async (c) => {
  const body = await c.req.json();

  const schema = z.object({
    model: z.string().min(1),
    messages: z.array(
      z.object({
        role: z.enum(["system", "user", "assistant", "tool"]),
        /*
         * Accepts OpenAI's content-parts array as well as a plain string.
         *
         * A client that has already resolved images (or one that speaks the
         * OpenAI shape natively) can post `image_url` data URLs directly. The
         * gateway converts them to internal parts before routing, so the planner
         * still decides delivery per model.
         */
        content: z
          .union([
            z.string(),
            z.null(),
            z.array(
              z.union([
                z.object({ type: z.literal("text"), text: z.string() }),
                z.object({
                  type: z.literal("image_url"),
                  image_url: z.object({ url: z.string() }),
                }),
              ]),
            ),
          ])
          .optional(),
        tool_call_id: z.string().optional(),
        tool_calls: z
          .array(
            z.object({
              id: z.string(),
              type: z.literal("function").optional(),
              function: z.object({ name: z.string(), arguments: z.string() }),
            }),
          )
          .optional(),
      }),
    ).min(1),
    max_tokens: z.number().int().positive().optional(),
    temperature: z.number().min(0).max(2).optional(),
    stream: z.boolean().optional(),
    tools: z
      .array(
        z.object({
          type: z.literal("function").optional(),
          function: z.object({
            name: z.string(),
            description: z.string().optional(),
            parameters: z.record(z.string(), z.unknown()).optional(),
          }),
        }),
      )
      .optional(),
    tool_choice: z
      .union([z.enum(["auto", "none", "required"]), z.object({ type: z.string(), function: z.object({ name: z.string() }) })])
      .optional(),
    /*
     * Opt into the MCP agent loop. A gateway extension, not part of OpenAI's
     * schema — clients that do not know it simply never send it, and behaviour
     * is unchanged for them.
     */
    mcp: z.boolean().optional(),
    mcp_servers: z.array(z.string()).optional(),
    /*
     * Gateway extension: advertise the `web_search` tool to the model.
     *
     * Deliberately separate from `mcp`. Search needs no registered server and no
     * `mcp.invoke` permission, so gating it behind the MCP switch would make one
     * feature silently depend on an unrelated security decision.
     */
    web_search: z.boolean().optional(),
    /*
     * Gateway extension: advertise the `python` tool to the model.
     *
     * Same independence as `web_search`: the sandbox container is the
     * containment, not a role check, so no MCP permission gates it. Absent or
     * false, no script ever runs and nothing about the request changes.
     */
    python: z.boolean().optional(),
    /*
     * Gateway extension: reasoning effort for models that expose thinking
     * levels (models.dev's `reasoning_options` effort values). Passed through to
     * adapters that understand it; ignored by the rest.
     */
    reasoning_effort: z.enum(["low", "medium", "high", "max"]).optional(),
    /*
     * Gateway extension: attachments to ingest before routing.
     *
     * Deliberately a field on the chat request rather than a separate upload
     * endpoint. Extraction happens in memory and belongs to exactly one turn, so
     * an upload endpoint would need storage, a retention policy and a delete
     * path — all to hold a file for the few milliseconds between two requests.
     * Sending the bytes with the message keeps the file's whole life inside one
     * request, and nothing outlives it.
     */
    attachments: z
      .array(
        z.object({
          /** Original filename; used for display and as a mild format hint. */
          name: z.string().min(1).max(255),
          /** Base64, no data-URL prefix. */
          data: z.string().min(1),
        }),
      )
      .max(10)
      .optional(),
    /*
     * Gateway extension: whether the caller's own personalization (custom
     * instructions, tone, memory, knowledge, skills, quick answers) is attached
     * to this request.
     *
     * Defaults to ON. That is the right default for this gateway: the account is
     * the person using it, every loader returns nothing until they have set
     * something, and a request that must be read literally can say `false`.
     * A stock OpenAI client cannot send this field at all, so no existing agent
     * changed behaviour without opting in.
     */
    personalize: z.boolean().optional(),
  });

  const parsed = schema.safeParse(body);
  if (!parsed.success) {
    // OpenAI's envelope, not Waypoint's: this is the OpenAI-compatible surface,
    // and a client library parsing `{error:{message}}` breaks on `{success:false}`.
    return c.json(
      {
        error: {
          message: parsed.error.message,
          type: "invalid_request_error",
          param: null,
          code: "validation_error",
        },
      },
      400,
    );
  }

  /*
   * MCP execution is a separate power from MCP administration, so it has its own
   * permission. Enforced here (at the request boundary) rather than inside the
   * agent loop, so no code path can reach execution without passing through it.
   *
   * A caller who lacks it gets a clear 403 rather than a request that silently
   * loses its tools.
   *
   * `mcpDefault` comes from the GatewayKey: a stock OpenAI-compatible client has
   * no way to send this Waypoint-only field, so the capability is attached to
   * the credential instead. The permission check still runs — a key cannot grant
   * what its owner's role does not have — and an explicit `mcp: false` is
   * honoured over the key, so a client CAN opt out per request.
   */
  const keyImpliesMcp = c.get("mcpDefault") === true;
  const wantsMcp =
    parsed.data.mcp === true ||
    (parsed.data.mcp_servers?.length ?? 0) > 0 ||
    (keyImpliesMcp && parsed.data.mcp !== false);

  if (wantsMcp && !may(c, "mcp.invoke")) {
    return c.json(
      {
        error: {
          message: keyImpliesMcp && parsed.data.mcp === undefined
            ? "MCP tool invocation is not permitted for this key's owner."
            : "MCP tool invocation is not permitted for this account.",
          type: "invalid_request_error",
          param: "mcp",
          code: "mcp_invoke_forbidden",
        },
      },
      403,
    );
  }

  try {
    // OpenAI tool definitions are wrapped in `{type:"function", function:{…}}`;
    // the normalized core stores the bare definition.
    const tools = parsed.data.tools?.map((t) => ({
      name: t.function.name,
      description: t.function.description,
      parameters: t.function.parameters,
    }));

    const toolChoice =
      typeof parsed.data.tool_choice === "string"
        ? parsed.data.tool_choice
        : parsed.data.tool_choice?.function?.name
          ? { name: parsed.data.tool_choice.function.name }
          : undefined;

    /*
     * Personalization, resolved BEFORE attachments are ingested.
     *
     * The order matters for one case: a question that matches a `direct` quick
     * answer is answered from storage, and running the attachment pipeline first
     * would have extracted the file, and possibly paid for a vision call to
     * describe an image, for a reply that never reaches a model.
     */
    const userId = c.get("userId") as string;
    const question = lastUserText(parsed.data.messages);

    /*
     * The shared assembler, so this route and the Anthropic, Responses and Gemini
     * ones inject the same blocks in the same order. A `direct` quick answer still
     * ends the turn here, in this protocol's own envelope.
     */
    const personal = await personalPrompt(userId, question, {
      personalize: parsed.data.personalize,
    });

    /*
     * A direct quick answer ends the turn here.
     *
     * This is the whole point of the feature: a question the person has already
     * answered for themselves costs no provider call and no tokens. The usage
     * counter is bumped without being awaited, because delaying a reply to
     * increment a number is the wrong trade.
     */
    if (personal.direct) {
      void recordQuickAnswerUse(personal.direct.id);
      const answer = personal.direct.body;
      const id = `chatcmpl-${Date.now()}`;
      const created = Math.floor(Date.now() / 1000);

      if (parsed.data.stream) {
        const encoder = new TextEncoder();
        const frame = (payload: unknown) => encoder.encode(`data: ${JSON.stringify(payload)}\n\n`);
        const chunk = (delta: unknown, finish: string | null = null) => ({
          id,
          object: "chat.completion.chunk",
          created,
          model: parsed.data.model,
          choices: [{ index: 0, delta, finish_reason: finish }],
        });

        const stream = new ReadableStream({
          start(controller) {
            controller.enqueue(frame(chunk({ role: "assistant", content: "" })));
            controller.enqueue(frame(chunk({ content: answer })));
            controller.enqueue(frame(chunk({}, "stop")));
            controller.enqueue(encoder.encode("data: [DONE]\n\n"));
            controller.close();
          },
        });

        return new Response(stream, {
          headers: {
            "Content-Type": "text/event-stream",
            "Cache-Control": "no-cache",
            "X-Accel-Buffering": "no",
          },
        });
      }

      return c.json({
        id,
        object: "chat.completion",
        created,
        model: parsed.data.model,
        choices: [
          { index: 0, message: { role: "assistant", content: answer }, finish_reason: "stop" },
        ],
        /* No model ran, so there is nothing to bill and nothing to attribute. */
        usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
        waypoint: { provider: "quick-answer", latency_ms: 0, quick_answer: personal.direct.title },
      });
    }

    /*
     * Ingest attachments and build the messages for THIS model.
     *
     * Done before routing because the shape of the request depends on what the
     * target model can accept: an image becomes a native part for a vision model
     * and a text description for a text-only one. Resolving it later would mean
     * handing every adapter a request it might reject outright.
     */
    const messages = await buildMessages(
      parsed.data.messages,
      parsed.data.attachments,
      parsed.data.model,
      c.req.raw.signal,
    );

    /*
     * The personalization blocks go in FRONT of the client's messages as one
     * system message; `personalPrompt` documents why it is one and why the order
     * is fixed.
     */
    if (personal.system) {
      messages.unshift({ role: "system", content: personal.system });
    }

    /*
     * Streaming and buffered are mutually exclusive paths, and each makes its own
     * provider call.
     *
     * This is not a style choice. `chat()` was previously awaited *before* this
     * check and its result was discarded on the streaming path, so every
     * `stream: true` request ran a COMPLETE buffered generation first and only
     * then opened the stream. The client sat silent for that whole first
     * generation — which is what "stuck on processing" was — the upstream was
     * billed twice, and both calls wrote their own `requests` row, so streamed
     * traffic was double-counted in Cost/Usage.
     */
    if (parsed.data.stream) {
      const model = parsed.data.model;
      const id = `chatcmpl-${Date.now()}`;
      const created = Math.floor(Date.now() / 1000);
      const encoder = new TextEncoder();

      const frame = (payload: unknown) => encoder.encode(`data: ${JSON.stringify(payload)}\n\n`);

      const body = new ReadableStream({
        async start(raw) {
          /*
           * The client's disconnect signal. `c.req.raw.signal` aborts when the
           * socket closes, which is the only reliable notification we get that
           * nobody is reading this response any more.
           *
           * Everything below is routed through `guardedController` rather than
           * `raw` directly: once the client is gone, `enqueue` throws on a
           * cancelled stream, and this handler's own catch would then try to
           * write an error frame to the same dead stream.
           */
          const signal = c.req.raw.signal;
          const controller = guardedController(raw, signal);

          const chunk = (delta: unknown, finish: string | null = null) => ({
            id,
            object: "chat.completion.chunk",
            created,
            model,
            choices: [{ index: 0, delta, finish_reason: finish }],
          });

          try {
            controller.enqueue(frame(chunk({ role: "assistant", content: "" })));

            for await (const event of providerService.chatStream(callerOf(c), {
              model,
              messages,
              maxTokens: parsed.data.max_tokens,
              temperature: parsed.data.temperature,
              signal,
              ...(tools?.length ? { tools } : {}),
              ...(toolChoice ? { toolChoice } : {}),
              ...(wantsMcp ? { mcp: true } : {}),
              ...(parsed.data.mcp_servers?.length ? { mcpServers: parsed.data.mcp_servers } : {}),
              ...(parsed.data.web_search ? { webSearch: true } : {}),
              ...(parsed.data.python ? { python: true } : {}),
              ...(parsed.data.reasoning_effort ? { reasoningEffort: parsed.data.reasoning_effort } : {}),
            })) {
              if (event.type === "text") {
                controller.enqueue(frame(chunk({ content: event.delta })));
              } else if (event.type === "reasoning") {
                /*
                 * Reasoning travels as `reasoning_content` — the DeepSeek spelling,
                 * which OpenRouter and most compatible clients already read. It is
                 * NOT sent as `content`: a client that did not ask for reasoning
                 * would otherwise render the model's scratchpad as its answer.
                 *
                 * Clients that do not know the field ignore it, so this is
                 * additive for every existing consumer.
                 */
                controller.enqueue(frame(chunk({ reasoning_content: event.delta })));
              } else if (event.type === "tool_call") {
                controller.enqueue(
                  frame(
                    chunk({
                      tool_calls: [
                        {
                          index: event.index,
                          ...(event.id ? { id: event.id } : {}),
                          type: "function",
                          function: {
                            ...(event.name ? { name: event.name } : {}),
                            ...(event.argumentsDelta ? { arguments: event.argumentsDelta } : {}),
                          },
                        },
                      ],
                    }),
                  ),
                );
              } else if (event.type === "tool_result") {
                /*
                 * A tool the GATEWAY ran (MCP). Sent as a gateway extension so a
                 * client can show that a local process executed.
                 *
                 * `finish_reason` stays null and `tool_calls` is absent: this is
                 * NOT a call for the client to perform, and marking it as one
                 * would make a client execute the same tool a second time.
                 */
                controller.enqueue(
                  frame({
                    ...chunk({}),
                    waypoint_tool_result: {
                      tool_call_id: event.id,
                      name: event.name,
                      ok: event.ok,
                      content: event.content,
                    },
                  }),
                );
              } else if (event.type === "done") {
                controller.enqueue(frame(chunk({}, event.finishReason)));
                if (event.usage) {
                  controller.enqueue(
                    frame({
                      id,
                      object: "chat.completion.chunk",
                      created,
                      model,
                      choices: [],
                      usage: {
                        prompt_tokens: event.usage.inputTokens,
                        completion_tokens: event.usage.outputTokens,
                        total_tokens: event.usage.totalTokens,
                      },
                    }),
                  );
                }
              }
            }
            controller.enqueue(encoder.encode("data: [DONE]\n\n"));
          } catch (err: any) {
            controller.enqueue(frame({ error: { message: err?.message ?? "stream failed" } }));
          } finally {
            controller.close();
          }
        },
      });

      return new Response(body, {
        headers: {
          "Content-Type": "text/event-stream",
          "Cache-Control": "no-cache",
          // `Connection` is a hop-by-hop header and must not be set by the origin.
          // Emitting keep-alive here made nginx report "upstream prematurely closed
          // connection" on long streams (client saw ECONNRESET) even though the API
          // logged 200 — direct-to-API calls were unaffected. `X-Accel-Buffering: no`
          // is the documented way to ask a proxy not to buffer this response.
          "X-Accel-Buffering": "no",
        },
      });
    }

    // Buffered path: one provider call, no SSE.
    const response = await providerService.chat(callerOf(c), {
      model: parsed.data.model,
      messages,
      maxTokens: parsed.data.max_tokens,
      temperature: parsed.data.temperature,
      // Buffered calls cannot cancel their in-flight upstream fetch (no adapter
      // takes a signal), but the router stops retrying and stops failing over
      // as soon as this aborts, so a disconnected client costs one generation
      // rather than several.
      signal: c.req.raw.signal,
      stream: false,
      ...(tools?.length ? { tools } : {}),
      ...(toolChoice ? { toolChoice } : {}),
      ...(wantsMcp ? { mcp: true } : {}),
      ...(parsed.data.mcp_servers?.length ? { mcpServers: parsed.data.mcp_servers } : {}),
      ...(parsed.data.web_search ? { webSearch: true } : {}),
      ...(parsed.data.python ? { python: true } : {}),
      ...(parsed.data.reasoning_effort ? { reasoningEffort: parsed.data.reasoning_effort } : {}),
    });

    return c.json({
      id: response.id,
      object: "chat.completion",
      created: Math.floor(Date.now() / 1000),
      model: response.model,
      choices: [
        {
          index: 0,
          message: {
            role: "assistant",
            // OpenAI sends null (not "") for a turn that only called tools.
            content: response.toolCalls?.length ? null : response.content,
            ...(response.toolCalls?.length
              ? {
                  tool_calls: response.toolCalls.map((call) => ({
                    id: call.id,
                    type: "function",
                    function: { name: call.name, arguments: call.arguments },
                  })),
                }
              : {}),
          },
          finish_reason: response.finishReason,
        },
      ],
      usage: {
        prompt_tokens: response.usage.inputTokens,
        completion_tokens: response.usage.outputTokens,
        total_tokens: response.usage.totalTokens,
        cache_read_input_tokens: response.usage.cacheReadTokens ?? 0,
      },
      waypoint: {
        provider: response.provider,
        latency_ms: response.latencyMs,
      },
    });
  } catch (err: any) {
    /*
     * A policy refusal is a 4xx in the caller's own envelope, not a 502. The
     * routing layer throws it when a key is restricted away from every provider
     * that could serve the model, and answering "upstream error" would read as an
     * outage and invite a retry that can never succeed.
     */
    if (isGatewayPolicyError(err)) {
      return protocolError(c, "openai", err.message, err.status, { code: err.code });
    }
    return c.json(
      {
        error: {
          message: err?.message ?? "Upstream provider error.",
          type: "api_error",
          param: null,
          code: "provider_error",
        },
      },
      502,
    );
  }
});
