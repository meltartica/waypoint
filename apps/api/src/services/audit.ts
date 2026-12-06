/**
 * The audit trail: who changed what, when, and through which credential.
 *
 * ## Written where the change is made, guaranteed where it is not
 *
 * Every handler that mutates configuration records its own entry, with a
 * field-level diff - that is the useful part. But a scheme that depends only on
 * handlers remembering it has the same failure mode as the decorative switches
 * this project keeps finding: the next route added is the one that forgets.
 *
 * So there are two layers:
 *
 * 1. **Handlers call `recordAudit`** with the detail (which fields changed, from
 *    what to what). This sets a flag on the request.
 * 2. **`auditMutations()` middleware** runs for every mutating request and, after
 *    the response, writes a COARSE entry for anything that did not flag itself.
 *    It cannot describe the change, but it guarantees a mutation is never silent,
 *    and `coarse: true` marks the gap as a gap.
 *
 * ## Secrets are never stored
 *
 * `changes` is rendered in a dashboard and read by anyone holding the permission.
 * A field whose name matches a credential pattern is recorded as *changed*, never
 * as a value - including the "from" side, which is just as sensitive. This is
 * enforced inside `diff()` by field name rather than by asking each caller to
 * remember, because the caller is exactly the code that has the secret in hand.
 */
import type { Context } from "hono";
import { prisma } from "./prisma.js";
import { settingMs, settingNumber } from "./instance-settings.js";
import { logger } from "@waypoint/utils";

export type AuditTargetType =
  | "role"
  | "user"
  | "gateway_key"
  | "account"
  | "routing"
  | "budget"
  | "provider_config"
  | "webhook"
  | "mcp"
  | "request"
  /** A tenant, and the assignments that move a user or an account between pools (T3-4b). */
  | "tenant"
  /** An instance setting or the reset of one (see instance-settings.ts). */
  | "settings";

export interface AuditEntry {
  actorId?: string | null;
  actorEmail?: string | null;
  targetType: AuditTargetType;
  targetId?: string | null;
  targetLabel?: string | null;
  action: string;
  changes?: Record<string, unknown> | null;
  via?: string | null;
  clientIp?: string | null;
  coarse?: boolean;
}

/**
 * Field names whose VALUES are never recorded.
 *
 * **Specific substrings, not loose ones.** A first version included `session` and
 * `token`, which redacted `maxSessions` - a real setting whose change then looked
 * like a credential rotation - and would have redacted any `maxOutputTokens`. The
 * names below are credential-shaped and cannot collide with a counter.
 *
 * Matched case-insensitively as a substring, so `apiKeyHash`, `sessionCookie` and
 * `passwordEncrypted` are all covered without an exhaustive list that would go
 * stale the moment a provider adds a credential field.
 */
const SECRET_FIELDS = [
  "apikey",
  "keyhash",
  "secret",
  "password",
  "cookie",
  "credential",
  "signature",
  "authorization",
  "privatekey",
  "accesstoken",
  "refreshtoken",
  "sessiontoken",
  "sessioncookie",
  "oauthcode",
  "encrypted",
];

export function isSecretField(name: string): boolean {
  const lower = name.toLowerCase();
  return SECRET_FIELDS.some((needle) => lower.includes(needle));
}

function redactValue(field: string, value: unknown): unknown {
  if (isSecretField(field)) return value === undefined || value === null ? null : "[redacted]";
  return value;
}

/**
 * Field-level diff between two versions of a row.
 *
 * Only fields present in `after` are compared, and only fields whose value
 * actually changed are returned - so an update that sets the same values is not
 * recorded as a change, which is what makes the log readable.
 */
export function diff(
  before: Record<string, unknown> | null | undefined,
  after: Record<string, unknown> | null | undefined,
): Record<string, { from: unknown; to: unknown }> | null {
  /*
   * A deletion has no "after", so the entries describe what was REMOVED. Returning
   * null here (the first version did) left every delete with an empty diff, which
   * is the case where the trail matters most: nobody can inspect a row that no
   * longer exists to work out what it was.
   */
  if (!after && before) {
    const removed: Record<string, { from: unknown; to: unknown }> = {};
    for (const [field, value] of Object.entries(before)) {
      removed[field] = { from: redactValue(field, value), to: null };
    }
    return Object.keys(removed).length > 0 ? removed : null;
  }
  if (!after) return null;

  const changes: Record<string, { from: unknown; to: unknown }> = {};
  /*
   * Fields REMOVED while others changed.
   *
   * The whole-record case above was handled, but an `after` that still exists with a field
   * missing fell through: `PATCH /accounts/:id` that clears an endpoint while renaming an
   * account recorded the rename and said nothing about the endpoint going away. A trail
   * that reports some of a change is worse than one that reports none, because it reads as
   * complete. Found by a test that asserted the deletion case on a partial update.
   */
  if (before) {
    for (const [field, value] of Object.entries(before)) {
      if (field in after) continue;
      changes[field] = { from: redactValue(field, value), to: null };
    }
  }
  for (const [field, value] of Object.entries(after)) {
    if (isSecretField(field)) {
      // Recorded as a change without either side's value.
      const beforeValue = before?.[field];
      if (beforeValue === undefined || JSON.stringify(beforeValue) !== JSON.stringify(value)) {
        changes[field] = { from: "[redacted]", to: "[redacted]" };
      }
      continue;
    }
    const beforeValue = before?.[field];
    // Dates serialise identically to their ISO form under JSON.stringify, so a
    // Date and its string are not reported as a change.
    if (JSON.stringify(beforeValue ?? null) !== JSON.stringify(value ?? null)) {
      changes[field] = { from: beforeValue ?? null, to: value ?? null };
    }
  }
  return Object.keys(changes).length > 0 ? changes : null;
}

/*
 * Queue.
 *
 * Audit writes must not be able to fail the change they describe, and must not add
 * a round trip to it either. They are queued and drained like the request log, and
 * `flushAudit()` is awaited on shutdown so a restart does not lose the last few.
 */
const pending: (() => Promise<void>)[] = [];
const MAX_PENDING = () => settingNumber("audit.maxPending", 1_000);
let drainPromise: Promise<void> | null = null;
let dropped = 0;
let written = 0;

export function auditStats(): { pending: number; written: number; dropped: number } {
  return { pending: pending.length, written, dropped };
}

function enqueue(job: () => Promise<void>): void {
  if (pending.length >= MAX_PENDING()) {
    dropped++;
    return;
  }
  pending.push(job);
  void drain();
}

function drain(): Promise<void> {
  if (drainPromise) return drainPromise;
  const run = (async () => {
    while (pending.length > 0) {
      const job = pending.shift()!;
      try {
        await job();
        written++;
      } catch (err) {
        // A failed audit write is reported and skipped: one bad row must not wedge
        // every later one.
        logger.error(`Failed to write an audit row: ${(err as Error)?.message ?? err}`);
      }
    }
  })();
  drainPromise = run;
  void run.finally(() => {
    if (drainPromise === run) drainPromise = null;
  });
  return run;
}

/** Write everything queued, then resolve. */
export function flushAudit(): Promise<void> {
  return drain();
}

/** Record a change. Never throws and never blocks the caller. */
export function recordAudit(entry: AuditEntry): void {
  const row = {
    actorId: entry.actorId ?? null,
    actorEmail: entry.actorEmail ?? null,
    targetType: entry.targetType,
    targetId: entry.targetId ?? null,
    targetLabel: entry.targetLabel ?? null,
    action: entry.action,
    changes: (entry.changes ?? undefined) as object | undefined,
    via: entry.via ?? null,
    clientIp: entry.clientIp ?? null,
    coarse: entry.coarse ?? false,
  };
  enqueue(async () => {
    await prisma.auditLog.create({ data: row });
  });
}

/**
 * Record a change from inside a route handler, taking the actor from the request.
 *
 * The `audited` flag tells the middleware this request is already described, so it adds no coarse
 * duplicate.
 */
export async function auditFrom(
  c: Context,
  entry: Omit<AuditEntry, "actorId" | "actorEmail" | "via" | "clientIp">,
): Promise<void> {
  const actorId = c.get("userId") as string | undefined;
  const keyPrefix = c.get("gatewayKeyPrefix") as string | undefined | null;
  c.set("audited", true);

  // The email is worth resolving once per entry rather than storing an id nobody
  // can read after the account is deleted.
  let actorEmail: string | null = null;
  if (actorId) {
    const actor = await prisma.user.findUnique({ where: { id: actorId }, select: { email: true } });
    actorEmail = actor?.email ?? null;
  }

  recordAudit({
    ...entry,
    actorId: actorId ?? null,
    actorEmail,
    via: keyPrefix ? `key ${keyPrefix}` : "dashboard",
    clientIp: (c.get("clientIp") as string | undefined) ?? null,
  });
}

/*
 * The actor, carried across the mount boundary.
 *
 * `app.route()` gives the mounted router its OWN Hono Context, so a variable set by
 * that router's `authMiddleware` is invisible to middleware registered on the parent
 * app. The coarse fallback runs on the parent, which is what makes it a guarantee -
 * it cannot be forgotten by a router - but that also means it could not see who
 * acted, and an audit entry with no actor answers very little.
 *
 * Keyed by the Request, which is the same object on both sides. This is the same
 * mechanism the concurrency slot uses to outlive a handler (`gateway-limits.ts`),
 * for the same reason.
 */
const actors = new WeakMap<Request, { userId?: string | null; keyPrefix?: string | null; clientIp?: string | null }>();

/** Called by the authenticating middleware, so the audit layer knows who acted. */
export function rememberAuditActor(
  request: Request,
  actor: { userId?: string | null; keyPrefix?: string | null; clientIp?: string | null },
): void {
  actors.set(request, actor);
}

export function actorFor(request: Request): { userId: string | null; keyPrefix: string | null; clientIp: string | null } {
  const found = actors.get(request);
  return {
    userId: found?.userId ?? null,
    keyPrefix: found?.keyPrefix ?? null,
    clientIp: found?.clientIp ?? null,
  };
}

/*
 * Mutating paths that are NOT configuration changes.
 *
 * Generation surfaces write a `requests` row instead; auth records every login attempt nobody asked for;
 * incognito keeps no record at all; and a download has nothing to describe.
 */
function isAuditablePath(path: string): boolean {
  if (path.startsWith("/v1/chat") || path.startsWith("/v1/responses")) return false;
  if (path.startsWith("/v1/messages")) return false;
  if (path.startsWith("/v1beta/")) return false;
  if (path.startsWith("/api/chat") || path.startsWith("/api/generate")) return false;
  if (path.startsWith("/mcp/")) return false;
  if (path.startsWith("/auth") || path === "/chat/incognito" || path === "/export") return false;
  return true;
}

/** The target type implied by the path, for the coarse fallback entry. */
export function targetTypeForPath(path: string): AuditTargetType {
  if (path.startsWith("/users/roles")) return "role";
  if (path.startsWith("/users")) return "user";
  if (path.includes("gateway-keys")) return "gateway_key";
  if (path.startsWith("/accounts")) return "account";
  if (path.startsWith("/system/routing")) return "routing";
  if (path.includes("budget")) return "budget";
  if (path.includes("/config")) return "provider_config";
  if (path.startsWith("/webhooks")) return "webhook";
  if (path.startsWith("/mcp")) return "mcp";
  return "request";
}

const METHOD_ACTION: Record<string, string> = {
  POST: "create",
  PUT: "update",
  PATCH: "update",
  DELETE: "delete",
};

/**
 * Guarantee that a mutating request is recorded.
 *
 * Runs AFTER the handler, so it can see the status code: a request that failed
 * validation changed nothing and must not appear in the trail as though it had.
 * Only successful mutations are recorded, and only if no handler described them.
 */
export function auditMutations() {
  return async (c: Context, next: () => Promise<void>) => {
    const method = c.req.method;
    const mutating = method === "POST" || method === "PUT" || method === "PATCH" || method === "DELETE";
    if (!mutating || !isAuditablePath(c.req.path)) return next();

    await next();

    if (c.res.status >= 400) return;
    if (c.get("audited")) return;

    const actor = actorFor(c.req.raw);
    // The actor's email is resolved here too, or a coarse entry would name nobody.
    let actorEmail: string | null = null;
    if (actor.userId) {
      try {
        const row = await prisma.user.findUnique({ where: { id: actor.userId }, select: { email: true } });
        actorEmail = row?.email ?? null;
      } catch {
        // A lookup failure must not stop the entry being written.
      }
    }

    const action = METHOD_ACTION[method] ?? method.toLowerCase();
    recordAudit({
      actorId: actor.userId,
      actorEmail,
      targetType: targetTypeForPath(c.req.path),
      targetId: null,
      targetLabel: `${method} ${c.req.path}`,
      action,
      changes: null,
      via: actor.keyPrefix ? `key ${actor.keyPrefix}` : "dashboard",
      clientIp: actor.clientIp,
      coarse: true,
    });
  };
}
