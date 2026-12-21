import type { Context, Next } from "hono";
import { createHash } from "node:crypto";
import { prisma } from "../services/prisma.js";
import { authService } from "../services/auth.js";
import { enforceRateLimit } from "../services/gateway-rate-limit.js";
import { enforceConcurrencyLimit, isGenerationPath } from "../services/gateway-limits.js";
import { budgetMessage, evaluateBudgetsFor, isBlocking } from "../services/budgets.js";
import { notify } from "../services/webhooks.js";
import { rememberAuditActor } from "../services/audit.js";
import { resolveModelReference } from "../services/model-reference.js";
import type { ChatRequest } from "@waypoint/types";
import { modelAllowedByPolicy, parseModelPolicy } from "../services/model-policy.js";
import type { Caller } from "../services/provider.js";
import { requestMetadataFor } from "./request-metadata.js";
import { protocolErrorEnvelope, type Protocol, type ProtocolErrorOptions } from "../services/protocol-errors.js";

/**
 * Credential resolution for the coding-agent protocol surfaces.
 *
 * Each protocol carries its credential differently, so this accepts all of the
 * native styles and maps them to the same `userId` that `authMiddleware` sets —
 * which means every route can call `providerService.chat(callerOf(c), …)` and get
 * the same routing, attribution and permission behaviour.
 *
 *   Anthropic  x-api-key: sk_...        (+ anthropic-version)
 *   OpenAI     Authorization: Bearer ...
 *   Gemini     x-goog-api-key: ...   or   ?key=...
 *   Ollama     Authorization: Bearer ...
 *
 * A gateway key (`GatewayKey.keyHash`, SHA-256) OR a dashboard JWT is accepted,
 * so the dashboard can smoke-test every protocol.
 */

export type { Protocol };

function extractCredential(c: Context, protocol: Protocol): string | null {
  const bearer = c.req.header("Authorization");
  if (bearer?.startsWith("Bearer ")) return bearer.slice(7).trim();

  // Anthropic clients send x-api-key; accept it for any protocol.
  const apiKey = c.req.header("x-api-key");
  if (apiKey) return apiKey.trim();

  if (protocol === "gemini") {
    const goog = c.req.header("x-goog-api-key");
    if (goog) return goog.trim();
    const q = c.req.query("key");
    if (q) return q.trim();
  }

  return null;
}

/** Each protocol renders errors in its own envelope; Waypoint's shape would break clients. */
export function protocolError(
  c: Context,
  protocol: Protocol,
  message: string,
  status = 401,
  options?: ProtocolErrorOptions,
) {
  const envelope = protocolErrorEnvelope(protocol, message, status, options);
  for (const [name, value] of Object.entries(envelope.headers)) c.header(name, value);
  return c.json(envelope.body, envelope.status as 401);
}

/** Resolve a usable `userId`, or null when the credential is absent/invalid. */
export async function resolveCaller(c: Context, protocol: Protocol): Promise<string | null> {
  return (await resolveCallerDetail(c, protocol))?.userId ?? null;
}

/**
 * Who is calling, and with which credential.
 *
 * The credential's *identity* is needed as well as its owner: the request log
 * attributes each row to the gateway key that made the call, which is impossible
 * once the key has been reduced to a bare `userId`. A dashboard JWT has no
 * `GatewayKey` behind it, so `gatewayKeyId`/`gatewayKeyPrefix` stay null there.
 */
/**
 * Gateway-key policy: `{ requests: 100, window: "1m" }`; absent means unlimited.
 */
export interface CallerIdentity {
  userId: string;
  gatewayKeyId: string | null;
  gatewayKeyPrefix: string | null;
  /**
   * The key's request budget, as stored. Parsed and enforced by
   * `gateway-rate-limit.ts`, never here - this only carries the raw column so the
   * middleware stays a credential resolver.
   */
  rateLimits: unknown;
  /**
   * True when the request presented the PREVIOUS credential of a rotated key, still
   * inside its grace window (T3-3).
   *
   * Carried so the response can say so: a grace window with no signal is how a key
   * silently rots, and the caller is the only one who can roll the new credential out.
   */
  usedPreviousCredential?: boolean;
  /** When the grace window closes, so the warning can say how long is left. */
  previousCredentialExpiresAt?: Date | null;
  /**
   * The models this key may route: `"all"` (the stored default), a whitelist
   * array, or `{ mode: "deny", models }`. Parsed by `parseModelPolicy` and
   * enforced in `requireCaller`.
   */
  allowedModels: unknown;
  /**
   * Concurrent requests this key may have in flight. `0` (the default) is
   * unlimited. Enforced in `requireCaller`; the slot is held until the response
   * stream ends.
   */
  maxSessions: unknown;
  /**
   * When the key may be used: `{ enabled, hours: [start, end], days: [0-6] }`, in
   * server-local time. Absent or disabled means always.
   */
  schedule: unknown;
  /**
   * Providers this key may route to: `"all"` (the stored default) or a list of
   * provider ids. Enforced on the routing pool, not here, because whether a
   * provider can serve the requested model is only known once the pool is built.
   */
  allowedConnections: unknown;
  /**
   * Prefer the provider a model id is native to when several can serve it. Read
   * by the routing layer; see the `Caller` type in `services/provider.ts`.
   */
  autoResolve: boolean;
  /**
   * Lets this gateway key reach the configuration API surfaces. Also requires the
   * owner to hold the relevant permission, so it is a second lock rather than a
   * grant.
   */
  configManage: boolean;
  /**
   * The key's stored spend cap, carried from the row that authenticated the
   * request. The budget check takes it as an argument rather than re-reading a row
   * it was just handed.
   */
  keyBudget: unknown;
  /** The key's display name, so a cap breach can name the key rather than its id. */
  keyName?: string | null;
  /**
   * The key opted out of logging. `providerService` writes **no `requests` row
   * at all** for such a call — not a row with blanked fields, which would still
   * leave a timestamp, a token count and a cost behind.
   */
  noLog: boolean;
  /**
   * The key carries `mcpDefault`, so requests through it use MCP tools without
   * sending the `mcp: true` extension a stock OpenAI client does not know about.
   */
  mcpDefault: boolean;
}

/** Resolve the caller and the credential they presented, or null when invalid. */
export async function resolveCallerDetail(
  c: Context,
  protocol: Protocol,
): Promise<CallerIdentity | null> {
  const credential = extractCredential(c, protocol);
  if (!credential) return null;

  // Gateway key: stored only as a SHA-256 digest. `noLog` rides along so the
  // caller can suppress the usage row entirely — see `providerService`.
  const hash = createHash("sha256").update(credential).digest("hex");
  /*
   * The current digest, or the PREVIOUS one while its grace window is open (T3-3).
   *
   * One query rather than two: a rotation must not add a round trip to every
   * authenticated request, and the alternative (try current, then try previous) would
   * double the cost of the common case - a valid current key - to serve the rare one.
   */
  const key = await prisma.gatewayKey.findFirst({
    where: {
      active: true,
      OR: [
        { keyHash: hash },
        { previousKeyHash: hash, previousKeyExpiresAt: { gt: new Date() } },
      ],
    },
    select: {
      id: true,
      userId: true,
      keyPrefix: true,
      keyHash: true,
      previousKeyPrefix: true,
      previousKeyHash: true,
      previousKeyExpiresAt: true,
      expiresAt: true,
      noLog: true,
      mcpDefault: true,
      rateLimits: true,
      allowedModels: true,
      maxSessions: true,
      schedule: true,
      allowedConnections: true,
      autoResolve: true,
      configManage: true,
      budget: true,
      name: true,
    },
  });
  if (key && (!key.expiresAt || key.expiresAt.getTime() >= Date.now())) {
    /*
     * Which credential was presented, and answer truthfully.
     *
     * `gatewayKeyPrefix` is what the request row records, so using the OLD prefix when
     * the old key called keeps the log honest about what was presented - recording the
     * new one would make a grace-window request indistinguishable from a current one,
     * which is exactly the thing an operator needs to see before closing the window.
     */
    // Presented hash is not the current one, so it can only have matched the previous.
    const usedPrevious = key.keyHash !== hash;
    return {
      userId: key.userId,
      gatewayKeyId: key.id,
      gatewayKeyPrefix: usedPrevious ? (key.previousKeyPrefix ?? key.keyPrefix) : key.keyPrefix,
      usedPreviousCredential: usedPrevious,
      previousCredentialExpiresAt: usedPrevious ? key.previousKeyExpiresAt : null,
      noLog: key.noLog,
      mcpDefault: key.mcpDefault,
      rateLimits: key.rateLimits,
      allowedModels: key.allowedModels,
      maxSessions: key.maxSessions,
      schedule: key.schedule,
      allowedConnections: key.allowedConnections,
      autoResolve: key.autoResolve,
      configManage: key.configManage,
      keyBudget: key.budget,
      keyName: key.name,
    };
  }

  // Dashboard JWT, so the UI can exercise these routes.
  try {
    return {
      // Throws when the token is revoked, which is what makes deleting a session end
      // an agent's access too and not only the dashboard's.
      userId: (await authService.verifyToken(credential)).userId,
      gatewayKeyId: null,
      gatewayKeyPrefix: null,
      noLog: false,
      // A JWT has no key behind it, so nothing implies MCP.
      mcpDefault: false,
      // ...nor a per-key budget: the caller is a person using the dashboard.
      rateLimits: null,
      // The dashboard user may route anything their accounts can serve.
      allowedModels: "all",
      // ...and is not subject to a key's concurrency cap or access window.
      maxSessions: 0,
      schedule: null,
      // A dashboard user routes through every connection, with no preference.
      allowedConnections: "all",
      autoResolve: false,
      // The dashboard is already the configuration surface; it needs no flag.
      configManage: false,
      // A dashboard session has no key, so no key cap and no key name.
      keyBudget: null,
      keyName: null,
    };
  } catch {
    return null;
  }
}

/**
 * The caller's address, for the request log.
 *
 * Prefers the headers our own nginx sets (`X-Real-IP` is `$remote_addr`, and
 * `X-Forwarded-For` is appended to, so the first entry is the client). Falling
 * back to the socket address is what covers a client pointed straight at the API
 * port, where no proxy adds those headers.
 *
 * **Not an authorisation input.** A caller that can reach the API port directly
 * can set either header itself, so this is evidence about where a request came
 * from, never proof.
 */
function clientIpFrom(c: Context): string | null {
  const real = c.req.header("x-real-ip")?.trim();
  if (real) return real;

  const forwarded = c.req.header("x-forwarded-for");
  if (forwarded) {
    const first = forwarded.split(",")[0]?.trim();
    if (first) return first;
  }

  try {
    // `env` is the Bun server object: index.ts passes it through `app.fetch`.
    const server = c.env as unknown as {
      requestIP?: (req: Request) => { address?: string } | null;
    };
    return server?.requestIP?.(c.req.raw)?.address ?? null;
  } catch {
    return null;
  }
}

/**
 * Everything a provider call needs for attribution, read off the context.
 *
 * A helper rather than letting each route build the object, because the failure
 * mode of forgetting a field is a silently NULL column — which is how
 * `gateway_key_id` went unpopulated in the first place. Call it *after*
 * `requireCaller`, which is what sets these.
 */
export function callerOf(c: Context): Caller {
  return {
    userId: c.get("userId"),
    gatewayKeyId: c.get("gatewayKeyId") ?? null,
    gatewayKeyPrefix: c.get("gatewayKeyPrefix") ?? null,
    clientIp: c.get("clientIp") ?? null,
    userAgent: c.get("userAgent") ?? null,
    requestMetadata: requestMetadataFor(c.req.raw),
    noLog: c.get("noLog") ?? false,
    // Routing policy. Parsed here so the provider layer receives a decision, not
    // a raw JSON column it has to interpret in two places.
    tenantId: c.get("tenantId") ?? null,
    allowedConnections: connectionList(c.get("allowedConnections")),
    autoResolve: c.get("autoResolve") ?? false,
  };
}

/** Providers a key may route to: `"all"` (or absent) means every connection. */
export function connectionList(stored: unknown): string[] | null {
  if (stored === "all" || stored == null) return null;
  if (!Array.isArray(stored)) return null;
  const ids = stored.filter((v): v is string => typeof v === "string" && v.trim() !== "");
  return ids.length > 0 ? ids : null;
}

interface Schedule {
  hours: [number, number];
  days: number[];
}

/**
 * Read a stored access schedule.
 *
 * Anything malformed returns null, which means "no schedule" — the same choice as
 * the rate limit and the model list, and for a stronger reason here: a bad value
 * that locked the key out would take the operator's own gateway away from them.
 *
 * Hours are **server-local** (UTC in the Docker stack). The dashboard says so; it
 * has no timezone field, and inventing one would silently reinterpret existing
 * rows.
 */
function parseSchedule(stored: unknown): Schedule | null {
  if (!stored || typeof stored !== "object" || Array.isArray(stored)) return null;

  const raw = stored as { enabled?: unknown; hours?: unknown; days?: unknown };
  if (raw.enabled !== true) return null;
  if (!Array.isArray(raw.hours) || raw.hours.length < 2) return null;

  const start = Number(raw.hours[0]);
  const end = Number(raw.hours[1]);
  if (!Number.isInteger(start) || !Number.isInteger(end)) return null;
  if (start < 0 || start > 23 || end < 0 || end > 23) return null;

  const days = Array.isArray(raw.days)
    ? raw.days.map(Number).filter((d) => Number.isInteger(d) && d >= 0 && d <= 6)
    : [];
  // An empty day list would mean "no day is allowed", i.e. a key that can never be
  // used. That is indistinguishable from a mistake, so it means every day.
  if (days.length === 0) return null;

  return { hours: [start, end], days: [...new Set(days)] };
}

/**
 * Whether the schedule is open right now.
 *
 * Hours are inclusive at both ends and wrap across midnight when `start > end`
 * (22 to 6 means the night shift), which is the reading a person expects from two
 * hour boxes and is why the wrap is handled rather than rejected.
 */
function scheduleOpenAt(schedule: Schedule, now: Date): boolean {
  const [start, end] = schedule.hours;
  const hour = now.getHours();
  const hourOk = start <= end ? hour >= start && hour <= end : hour >= start || hour <= end;
  return hourOk && schedule.days.includes(now.getDay());
}

function describeSchedule(schedule: Schedule): string {
  const names = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
  const days = schedule.days.map((d) => names[d]).join(", ");
  return `${String(schedule.hours[0]).padStart(2, "0")}:00 to ${String(schedule.hours[1]).padStart(2, "0")}:59 on ${days} (server time)`;
}

/**
 * The model this request names, or null when there is nothing to read.
 *
 * Two sources, because the protocol surfaces disagree about where a model lives:
 *
 *  - **The path**, for Gemini native: `/v1beta/models/<model>:generateContent`.
 *    Checking only the body silently skipped that entire surface — the policy was
 *    enforced everywhere except the one client that names its model in the URL.
 *  - **The JSON body**, for OpenAI/Anthropic/Ollama, which all put a top-level
 *    `model` field there.
 *
 * `c.req.json()` is used rather than the raw stream because Hono caches the parsed
 * body TEXT on the request: the route's own `c.req.json()` reuses that cache, so
 * the body is never consumed twice. (It is re-parsed, which is why this only runs
 * for a key that actually carries a restriction — `"all"` is the stored default
 * and returns before touching the body at all.)
 *
 * An unreadable body returns null and is allowed through: the route is about to
 * fail on the same body anyway, and refusing here would report a parse problem as
 * a policy problem.
 */
async function requestModel(c: Context): Promise<string | null> {
  const marker = "/v1beta/models/";
  if (c.req.path.startsWith(marker)) {
    const rest = c.req.path.slice(marker.length);
    const model = decodeURIComponent(rest.split(":")[0] ?? "").trim();
    if (model) return model;
  }

  if (c.req.method !== "POST") return null;
  try {
    const body = (await c.req.json()) as unknown;
    if (!body || typeof body !== "object") return null;
    const model = (body as { model?: unknown }).model;
    return typeof model === "string" && model.trim() !== "" ? model.trim() : null;
  } catch {
    return null;
  }
}

/** Middleware form: sets `userId` or short-circuits with the protocol's 401. */
export function requireCaller(protocol: Protocol) {
  return async (c: Context, next: Next) => {
    const identity = await resolveCallerDetail(c, protocol);
    if (!identity) {
      return protocolError(c, protocol, "Missing or invalid API key.");
    }

    /*
     * One place to refuse, so every policy denial is reported the same way.
     *
     * A refusal is invisible today: the caller sees a 4xx and moves on, and
     * nobody else learns that a key is being throttled, is outside its window, or
     * has spent its cap. Routing every refusal through here means the alert is a
     * property of refusing rather than something a new check has to remember.
     */
    const refuse = (message: string, status: number, code: string) => {
      notify({
        type: "request.refused",
        userId: identity.userId,
        // One alert per key per reason per window, not one per refused request.
        dedupeKey: `${identity.gatewayKeyId ?? identity.userId}:${code}`,
        payload: {
          code,
          status,
          message,
          protocol,
          gatewayKeyId: identity.gatewayKeyId,
          gatewayKeyPrefix: identity.gatewayKeyPrefix,
          clientIp: clientIpFrom(c),
          path: c.req.path,
        },
      });
      return protocolError(c, protocol, message, status, { code });
    };
    c.set("userId", identity.userId);
    // Attribution for the `requests` row. Recorded here because this is the only
    // place the credential is resolved, and consumed through `callerOf`.
    c.set("gatewayKeyId", identity.gatewayKeyId);
    c.set("gatewayKeyPrefix", identity.gatewayKeyPrefix);
    c.set("clientIp", clientIpFrom(c));
    c.set("userAgent", c.req.header("user-agent") ?? null);
    /*
     * Also handed to the audit layer, which runs on the PARENT context and cannot
     * read what this router set (see `rememberAuditActor`).
     */
    rememberAuditActor(c.req.raw, {
      userId: identity.userId,
      keyPrefix: identity.gatewayKeyPrefix,
      clientIp: clientIpFrom(c),
    });
    // Consumed by `providerService`, which writes NO row at all for such a key.
    c.set("noLog", identity.noLog);
    // Routing policy + the config-management flag, read through `callerOf`.
    c.set("allowedConnections", identity.allowedConnections);
    c.set("autoResolve", identity.autoResolve);
    c.set("configManage", identity.configManage);

    /*
     * Per-key request budget, BEFORE the role lookup.
     *
     * Ordered this way on purpose: the point of a limit is to shed load, and the
     * role query is a database round trip. A throttled request must not spend one.
     */
    const budget = enforceRateLimit(identity.gatewayKeyId, identity.rateLimits);
    if (!budget.allowed) {
      c.header("Retry-After", String(budget.retryAfterSeconds));
      return refuse(
        `Rate limit exceeded for this API key: ${budget.limit} requests per window. Retry in ${budget.retryAfterSeconds}s.`,
        429,
        "rate_limited",
      );
    }

    /*
     * The caller's own row, read ONCE for three purposes: the per-user request
     * limit, the per-user spend cap, and the role's permissions.
     *
     * It used to be read twice (once for permissions, once inside the budget
     * check), and the per-user limit had nowhere to live at all. One row, three
     * decisions, and the policy checks below take their inputs as arguments rather
     * than re-querying what this call already fetched.
     *
     * A missing row is not an error here: the key is valid, and a user deleted
     * mid-flight should get the default role rather than a crash.
     */
    const user = await prisma.user.findUnique({
      where: { id: identity.userId },
      select: {
        email: true,
        budget: true,
        rateLimits: true,
        role: { select: { name: true, permissions: true } },
        // The tenant decides which account pool this caller may reach (T3-4b).
        tenantId: true,
      },
    });

    /*
     * Tell the caller when it is on a rotated-out credential (T3-3).
     *
     * A grace window with no signal is how a key silently rots: the old credential keeps
     * working until one day it does not, and nobody noticed the deadline. The header
     * names the deadline so a client or an operator can act before it passes.
     */
    if (identity.usedPreviousCredential) {
      c.header("X-Waypoint-Key-Rotated", "true");
      if (identity.previousCredentialExpiresAt) {
        c.header("X-Waypoint-Key-Expires", identity.previousCredentialExpiresAt.toISOString());
      }
    }

    /*
     * The tenant, resolved from the USER rather than the key: membership is a property of
     * the person, so re-assigning someone moves every credential they hold at once. Read
     * from the row fetched below, which is why this sits after it.
     */
    c.set("tenantId", user?.tenantId ?? null);

    /*
     * Per-user request limit. Enforced in addition to the per-key one, because a
     * per-key limit cannot express "this person may make N requests a minute" —
     * they can mint another key.
     */
    const userLimit = enforceRateLimit(`user:${identity.userId}`, user?.rateLimits);
    if (!userLimit.allowed) {
      c.header("Retry-After", String(userLimit.retryAfterSeconds));
      return refuse(
        `Rate limit exceeded for your account: ${userLimit.limit} requests per window. Retry in ${userLimit.retryAfterSeconds}s.`,
        429,
        "account_rate_limited",
      );
    }

    /*
     * Per-key model policy, also before the role lookup.
     *
     * The dashboard has offered "restrict this key to these models" all along and
     * nothing read the column, so a key the operator had narrowed could call any
     * model on the instance. Enforced here rather than per route for the same
     * reason as the rate limit: one choke point covers every protocol surface and
     * a new one cannot forget it.
     */
    const policy = parseModelPolicy(identity.allowedModels);
    if (policy) {
      const model = await requestModel(c);
      /*
       * An alias or a provider-qualified id is checked on BOTH its name and the real
       * target, because either is a reasonable thing for an operator to have listed:
       * restricting a key to `fast` or `deepseek-v4.1-flash` should both work, and a
       * reference must not become a way around a model restriction by hiding the real id.
       */
      const resolved = model
        ? (await resolveModelReference({ model } as ChatRequest, { tenantId: user?.tenantId ?? null })).request.model
        : null;
      const permitted = model ? modelAllowedByPolicy(policy, model, resolved) : true;
      if (model && !permitted) {
        const listed = policy.models.slice(0, 8).join(", ") + (policy.models.length > 8 ? `, +${policy.models.length - 8} more` : "");
        return refuse(
          policy.mode === "deny"
            ? `This API key is not permitted to use model "${model}". Blocked models: ${listed}.`
            : `This API key is not permitted to use model "${model}". Allowed: ${listed}.`,
          403,
          "model_not_allowed",
        );
      }
    }

    /*
     * Access schedule. Checked on the generation surfaces only, so an operator
     * whose window has closed is not also locked out of listing models.
     */
    const schedule = parseSchedule(identity.schedule);
    if (schedule && isGenerationPath(c.req.path) && !scheduleOpenAt(schedule, new Date())) {
      return refuse(
        `This API key is outside its access schedule: ${describeSchedule(schedule)}.`,
        403,
        "outside_schedule",
      );
    }

    /*
     * Per-key concurrency cap (`GatewayKey.maxSessions`).
     *
     * Counted only where a response body is wrapped, because the slot must be held
     * until the STREAM ends: a stream occupies a slot for as long as the model is
     * thinking, and releasing it when the handler returns would count request
     * setup instead of concurrent work. The release is registered on the request
     * and drained by `withAdmission`, which is the only code that sees the real
     * end of a response.
     */
    if (isGenerationPath(c.req.path)) {
      const concurrency = enforceConcurrencyLimit(c.req.raw, identity.gatewayKeyId, identity.maxSessions);
      if (!concurrency.allowed) {
        c.header("Retry-After", "1");
        return refuse(
          `This API key is at its limit of ${concurrency.limit} concurrent request(s); ${concurrency.inFlight} are in flight. Retry shortly.`,
          429,
          "too_many_concurrent_requests",
        );
      }
    }

    /*
     * Spend caps, on generation paths only.
     *
     * A caller who has spent their limit should still be able to list models and
     * read their own usage; refusing those would make the cap look like an outage
     * and leave no way to see why. `budgetOverview` returns nothing at all when no
     * budget is configured, so an instance that never sets one pays one cached
     * lookup per request and no query.
     *
     * The LOWEST cap wins when several apply: the scopes are independent, and
     * "which one did I hit" has to be answerable, so nothing is combined.
     */
    if (isGenerationPath(c.req.path)) {
      const budgets = await evaluateBudgetsFor({
        userId: identity.userId,
        gatewayKeyId: identity.gatewayKeyId,
        keyBudget: identity.keyBudget,
        userBudget: user?.budget ?? null,
        keyLabel: identity.keyName ?? null,
        userLabel: user?.email ?? null,
      });
      const blocking = budgets.filter(isBlocking).sort((a, b) => b.fraction - a.fraction)[0];
      if (blocking) {
        /*
         * 429 rather than 403: every client in this ecosystem already backs off on
         * 429 for "quota exhausted", and unlike a rate limit this carries no
         * `Retry-After`, because the wait is the rest of the period, not seconds.
         * The message names the scope, the amount and the reset.
         */
        notify({
          type: "budget.threshold",
          userId: identity.userId,
          // Per scope and period: a cap is breached by every request until it
          // rolls over, and one alert per request would be the noise, not the
          // signal.
          dedupeKey: `${blocking.scope}:${blocking.id ?? "-"}:${blocking.periodStart}:block`,
          payload: { ...blocking, enforced: "block" },
        });
        return refuse(budgetMessage(blocking), 429, "budget_exceeded");
      }
      /*
       * A `warn` cap is reported on the response rather than only stored: a soft
       * limit nobody can see is the decorative-control bug in a new costume. The
       * header is on the response the caller already gets, so no extra round trip
       * and no log noise per request.
       */
      const warning = budgets.find((b) => b.exceeded && !isBlocking(b));
      if (warning) {
        c.header("X-Waypoint-Budget-Warning", budgetMessage(warning));
        notify({
          type: "budget.threshold",
          userId: identity.userId,
          dedupeKey: `${warning.scope}:${warning.id ?? "-"}:${warning.periodStart}:warn`,
          payload: { ...warning, enforced: "warn" },
        });
      }
    }

    /*
     * Resolve the role's permissions, exactly as `authMiddleware` does.
     *
     * Without this, `may(c, …)` and `requirePermission(…)` read an EMPTY array
     * for every gateway-key request and therefore deny it. That silently broke
     * the MCP gate: a key authenticated fine, then every `mcp.invoke` check
     * failed, so `mcpDefault` could never take effect on any protocol surface.
     *
     * Resolved per request rather than carried on the key, so a role edit takes
     * effect immediately rather than when the key is next reissued. Taken from the
     * row fetched above for the per-user limit and cap: one read, three decisions.
     */
    c.set("role", user?.role?.name ?? "viewer");
    c.set("permissions", user?.role?.permissions ?? []);

    /*
     * Only set when TRUE. Leaving it undefined for a false value keeps "no key
     * implied MCP" distinguishable from an explicit false, and means a route can
     * treat `undefined` as "the request decides".
     */
    if (identity.mcpDefault) c.set("mcpDefault", true);
    await next();
  };
}

/**
 * Accept a dashboard JWT **or** a gateway key that carries `configManage`, for the
 * configuration API surfaces.
 *
 * `GatewayKey.configManage` ("allow this API key to manage configuration") was
 * stored, editable and read by nothing - the same decorative-control bug as the
 * other four. Its meaning is fixed here: a key may reach the config routes only if
 * it opted in, **and** its owner holds the permission the route asks for. Two
 * locks, because the flag alone would let a key minted for a client tool change
 * where the gateway sends every user's traffic.
 *
 * The generation-path policies (rate limit, model policy, schedule, concurrency)
 * deliberately do **not** apply: a config call is not a generation, and charging
 * it against a request budget would make editing settings consume the quota the
 * settings are about.
 */
export function requireConfigCaller(protocol: Protocol = "openai") {
  return async (c: Context, next: Next) => {
    const identity = await resolveCallerDetail(c, protocol);
    if (!identity) {
      return protocolError(c, protocol, "Missing or invalid API key.");
    }

    if (identity.gatewayKeyId && !identity.configManage) {
      return protocolError(
        c,
        protocol,
        "This API key is not allowed to manage configuration. Turn on Config Management for the key to allow it.",
        403,
        { code: "config_not_allowed" },
      );
    }

    c.set("userId", identity.userId);
    c.set("gatewayKeyId", identity.gatewayKeyId);
    c.set("gatewayKeyPrefix", identity.gatewayKeyPrefix);
    c.set("clientIp", clientIpFrom(c));
    c.set("userAgent", c.req.header("user-agent") ?? null);
    c.set("noLog", identity.noLog);
    c.set("allowedConnections", identity.allowedConnections);
    c.set("autoResolve", identity.autoResolve);
    c.set("configManage", identity.configManage);

    // The same per-request role resolution `requireCaller` does, so `may()` and
    // `requirePermission()` behave identically on this surface.
    const user = await prisma.user.findUnique({
      where: { id: identity.userId },
      select: { role: { select: { name: true, permissions: true } } },
    });
    c.set("role", user?.role?.name ?? "viewer");
    c.set("permissions", user?.role?.permissions ?? []);

    await next();
  };
}
