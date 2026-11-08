/**
 * Outbound alerts.
 *
 * The events worth waking up for already existed as log lines, a `requests` row,
 * or a count on `/healthz`:
 *
 *  - an account benched because its credential is dead (`account-health.ts`)
 *  - a request the gateway refused on policy (rate limit, schedule, model, cap)
 *  - a request that failed at every provider
 *  - a spend cap breached, softly or hard
 *  - a credential about to expire, which nothing announced at all until the first
 *    request to fail because of it
 *
 * Each is now dispatched to whatever webhooks are subscribed to it.
 *
 * ## The three decisions that matter
 *
 * 1. **Delivery never touches the request path's success.** Every dispatch is
 *    fire-and-forget onto a small queue with a hard timeout, so a slow or dead
 *    endpoint cannot add latency to a chat request, and cannot fail one.
 * 2. **Storms are throttled by DEDUPE KEY, not by event type.** A cap breach is
 *    hit by every request until the period rolls over; without a floor the
 *    receiver gets thousands of identical alerts and the signal is the noise. The
 *    key is what makes two alerts "the same alert" (a key id, an account id), and
 *    the window is per key.
 * 3. **A failure is recorded, never hidden.** `lastStatus`/`lastError`/`failureCount`
 *    are on the row and in the UI, and nothing auto-disables: turning alerting off
 *    automatically is the one failure a monitoring feature must not have.
 *
 * ## Which webhooks receive an event
 *
 * An event carries the `userId` it belongs to. A caller-level event (a refused or
 * failed request, a cap breach on someone's key) goes to that person's webhooks.
 * An INSTANCE-level event (an account benched, the instance cap breached, a
 * credential expiring) has no natural owner, so it goes to every active webhook -
 * these are infrastructure facts that any operator watching the gateway wants.
 */
import { createHmac, randomUUID } from "node:crypto";
import { prisma } from "./prisma.js";
import { settingMs, settingNumber } from "./instance-settings.js";
import { withLease } from "./lease.js";
import { logger } from "@waypoint/utils";

/** Every event a webhook can subscribe to, with a sentence for the UI. */
export const WEBHOOK_EVENTS = {
  "request.refused": "A request was refused by gateway policy (rate limit, schedule, model, connections or a spend cap).",
  "request.failed": "A request failed at every provider it was routed to.",
  "account.quarantined": "An account was benched after a deterministic failure, so it is skipped for a while.",
  "budget.threshold": "A spend cap was reached. Action `block` also refused the request.",
  "credential.expiring": "An account credential expires within 24 hours.",
} as const;

export type WebhookEventType = keyof typeof WEBHOOK_EVENTS;

const EVENT_TYPES = Object.keys(WEBHOOK_EVENTS) as WebhookEventType[];

export function isWebhookEvent(value: string): value is WebhookEventType {
  return (EVENT_TYPES as string[]).includes(value);
}

/** How long one delivery may take before it is abandoned. */
const DELIVERY_TIMEOUT_MS = Number(process.env.WEBHOOK_TIMEOUT_MS ?? 5_000);
/** Floor between two alerts that share a dedupe key. */
const DEDUPE_WINDOW_MS = Number(process.env.WEBHOOK_DEDUPE_MS ?? 60_000);

export interface WebhookEvent {
  type: WebhookEventType;
  /** The person this belongs to, or null for an instance-level fact. */
  userId: string | null;
  /** What makes two alerts of this type "the same alert". */
  dedupeKey: string;
  payload: Record<string, unknown>;
}

/*
 * Dedupe memory. In-process, like the account bench, and for the same reason:
 * zero hops on the request path. The cost is that each replica throttles
 * independently, so N replicas can send up to N duplicates per window - which is
 * a far better failure than a round trip per refusal.
 */
const lastSent = new Map<string, number>();
/** Bounded diagnostics for `/healthz`, mirroring the request-log counters. */
let queued = 0;
let delivered = 0;
let failed = 0;
let throttled = 0;

export function webhookStats(): {
  pending: number;
  delivered: number;
  failed: number;
  throttled: number;
} {
  return { pending: queued, delivered, failed, throttled };
}

/** Every webhook the event should reach. */
async function targetsFor(event: WebhookEvent) {
  const rows = await prisma.webhook.findMany({
    where: {
      active: true,
      // A caller-level event is that person's business; an instance-level one is
      // anyone's who is watching.
      ...(event.userId ? { userId: event.userId } : {}),
    },
    select: { id: true, url: true, secret: true, events: true },
  });
  return rows.filter((row) => row.events.length === 0 || row.events.includes(event.type));
}

/**
 * Send one alert to every subscribed webhook.
 *
 * Synchronous in shape (so a test can await it) but never awaited by the request
 * path: see the callers.
 */
export async function dispatchEvent(event: WebhookEvent): Promise<number> {
  const dedupe = `${event.type}:${event.dedupeKey}`;
  const last = lastSent.get(dedupe);
  const now = Date.now();
  if (last && now - last < DEDUPE_WINDOW_MS) {
    throttled++;
    return 0;
  }
  lastSent.set(dedupe, now);
  // Bounded: a long-lived process must not accumulate one entry per key forever.
  if (lastSent.size > 5_000) lastSent.clear();

  let targets: Awaited<ReturnType<typeof targetsFor>>;
  try {
    targets = await targetsFor(event);
  } catch (err: any) {
    // The MAIN thing an alerting feature must not do is take down the thing it
    // reports on, so a database problem here is swallowed after being logged.
    logger.warn(`Webhook lookup failed for ${event.type}: ${err?.message ?? err}`);
    return 0;
  }
  if (targets.length === 0) return 0;

  const body = JSON.stringify({
    id: randomUUID(),
    type: event.type,
    at: new Date().toISOString(),
    data: event.payload,
  });

  const results = await Promise.all(targets.map((target) => deliver(target, event.type, body)));
  return results.filter(Boolean).length;
}

/** Fire and forget, for the request path. */
export function notify(event: WebhookEvent): void {
  queued++;
  void dispatchEvent(event)
    .catch(() => {})
    .finally(() => {
      queued--;
    });
}

async function deliver(
  target: { id: string; url: string; secret: string | null },
  type: WebhookEventType,
  body: string,
): Promise<boolean> {
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    "User-Agent": "Waypoint-Webhooks/1.0",
    "X-Waypoint-Event": type,
  };
  if (target.secret) {
    headers["X-Waypoint-Signature"] = `sha256=${createHmac("sha256", target.secret).update(body).digest("hex")}`;
  }

  try {
    const res = await fetch(target.url, {
      method: "POST",
      headers,
      body,
      // A receiver that accepts the connection and then stalls must not hold the
      // queue open indefinitely.
      signal: AbortSignal.timeout(DELIVERY_TIMEOUT_MS),
    });
    // Drain the body so the connection is released rather than left half-read.
    const text = await res.text().catch(() => "");
    const ok = res.ok;
    await record(target.id, res.status, ok ? null : `${res.status} ${text.slice(0, 200)}`.trim(), ok);
    if (ok) delivered++;
    else failed++;
    return ok;
  } catch (err: any) {
    /*
     * No response at all: DNS failure, refused connection, timeout. Recorded with
     * `lastStatus` NULL rather than a fake 0, so the UI can distinguish "answered
     * with an error" from "never answered".
     */
    await record(target.id, null, String(err?.message ?? err).slice(0, 300), false);
    failed++;
    return false;
  }
}

async function record(webhookId: string, status: number | null, error: string | null, ok: boolean) {
  try {
    await prisma.webhook.update({
      where: { id: webhookId },
      data: {
        lastDeliveryAt: new Date(),
        lastStatus: status,
        lastError: error,
        // A success clears the streak; failures accumulate so a flapping endpoint
        // is visible as a number rather than as an impression.
        failureCount: ok ? 0 : { increment: 1 },
      },
    });
  } catch {
    // The webhook may have been deleted mid-flight; nothing to record.
  }
}

/*
 * Credential expiry sweep.
 *
 * Nothing announced an expiring token before this: the first signal was a request
 * failing with a 401, which is the worst possible time to learn it.
 *
 * The alert repeats once per SWEEP (default every 6 hours, so up to four a day per
 * credential) rather than once ever, because a deadline nobody acted on is worth
 * repeating. The dedupe key carries the expiry date so that re-authorising the
 * account - which changes the deadline - is a new alert rather than a suppressed
 * one, and so a redeploy that re-runs the sweep does not start a new series for
 * the same deadline.
 */
const EXPIRY_WINDOW_MS = () => settingMs("webhooks.expiryWindowMs", 86_400_000);

export async function sweepExpiringCredentials(): Promise<number> {
  const soon = new Date(Date.now() + EXPIRY_WINDOW_MS());
  const accounts = await prisma.account.findMany({
    where: {
      active: true,
      OR: [
        { sessionExpiresAt: { not: null, lte: soon } },
        // `tokenExpiresAt` is a Unix timestamp in SECONDS, so the comparison is
        // done in seconds too; treating it as milliseconds would place every
        // deadline 50 years in the future and never alert.
        { tokenExpiresAt: { not: null, lte: Math.floor(soon.getTime() / 1000) } },
      ],
    },
    select: { id: true, provider: true, nickname: true, sessionExpiresAt: true, tokenExpiresAt: true },
  });

  let sent = 0;
  for (const account of accounts) {
    const expiresAt = account.sessionExpiresAt
      ? account.sessionExpiresAt.toISOString()
      : new Date((account.tokenExpiresAt ?? 0) * 1000).toISOString();
    sent += await dispatchEvent({
      type: "credential.expiring",
      userId: null,
      // Per account AND per deadline, so a re-authorised account alerts again and
      // the same deadline never starts a second series across restarts.
      dedupeKey: `${account.id}:${expiresAt.slice(0, 10)}`,
      payload: {
        accountId: account.id,
        provider: account.provider,
        nickname: account.nickname,
        expiresAt,
      },
    });
  }
  return sent;
}

/**
 * How long the sweep lease is held. It posts at most one webhook per expiring
 * credential, and an outbound HTTP call can be slow, so this is generous;
 * `withLease` renews while it runs.
 */
const LEASE_TTL_MS = 10 * 60_000;

/** Start the expiry sweep. Interval `0` disables it, including its queries. */
export function startCredentialSweep(): void {
  const hours = Number(process.env.CREDENTIAL_SWEEP_INTERVAL_HOURS ?? 6);
  if (!Number.isFinite(hours) || hours <= 0) {
    logger.info("Credential expiry sweep disabled (CREDENTIAL_SWEEP_INTERVAL_HOURS <= 0)");
    return;
  }
  const run = () => {
    /*
     * Leased: this sweep SENDS. Two workers both running it would deliver two
     * "your credential expires soon" webhooks for one credential, which is the kind
     * of duplicate a recipient cannot distinguish from a real second event.
     */
    void withLease("credential-sweep", LEASE_TTL_MS, () => sweepExpiringCredentials()).catch((err) => {
      logger.warn(`Credential expiry sweep failed: ${err?.message ?? err}`);
    });
  };
  // A short delay after boot, so it does not compete with the schema push and the
  // price sync that also run at startup.
  setTimeout(run, 30_000).unref?.();
  setInterval(run, hours * 60 * 60 * 1000).unref?.();
}
