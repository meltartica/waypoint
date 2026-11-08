/**
 * Per-account health, so a dead credential stops being retried on every request.
 *
 * Measured on the live gateway: `opencode_zen` answered "Insufficient account
 * funds" **201 times in five hours**, which is roughly one wasted upstream round
 * trip for every two successful requests. Nothing was wrong with the routing
 * logic; the pool simply never learned that one of its accounts could not serve
 * anything. The account had to be discovered dead again on every single call.
 *
 * So a deterministic failure benches that account for a short window. The rules
 * that matter, in order of how easy they are to get wrong:
 *
 * 1. **Only deterministic failures quarantine.** A 401/402/403/404 means the same
 *    request would fail the same way, so the attempt can only buy latency. 429 and
 *    5xx are TRANSIENT and must not bench an account: doing so would remove a
 *    healthy account from the pool exactly when the whole pool is under pressure.
 * 2. **Never quarantine the last usable account.** If every account is benched the
 *    pool is emptied and a request that might have succeeded after a recovered
 *    balance fails instantly. The caller falls back to the unfiltered pool, which
 *    is the same trade `capableAccounts` already makes when no account claims a
 *    model.
 * 3. **It is a FILTER, never an ordering.** `orderAccounts` rotates under
 *    round-robin, so hiding an account by moving it down the list silently stops
 *    working on most calls. Filtering is rotation-invariant.
 *
 * State is in-process, with a **shared broadcast** rather than shared state: a
 * local Map means zero hops on the request path, and each bench is published so
 * the other replicas skip the same account without a round trip per request.
 * Before that, N replicas each discovered the same dead account independently, so
 * an account proven dead on one replica was still retried by the others.
 */
import { upstreamStatus } from "@waypoint/adapters";
import { logger } from "@waypoint/utils";
import { publishBench, startBenchListener, type BenchMessage } from "./redis.js";
import { notify } from "./webhooks.js";
import { settingMs } from "./instance-settings.js";

/** Default bench time. Short enough that a topped-up account returns promptly. */
/*
 * A setting, not a constant: how long an account stays benched is an operational choice
 * that differs by provider (see instance-settings.ts).
 */
const DEFAULT_TTL_MS = () => settingMs("accounts.quarantineMs", 120_000);

function ttlMs(): number {
  const raw = Number(process.env.ACCOUNT_QUARANTINE_MS ?? DEFAULT_TTL_MS());
  // A malformed value falls back rather than disabling the feature: silently
  // switching it off would reintroduce the retry tax it exists to remove.
  return Number.isFinite(raw) && raw >= 0 ? raw : DEFAULT_TTL_MS();
}

interface Quarantine {
  until: number;
  reason: string;
}

const quarantined = new Map<string, Quarantine>();

/**
 * Statuses worth skipping without trying.
 *
 * 401 the credential is rejected (needs a human), 402 payment required, 403 the
 * plan does not cover this, 404 the model is not on this account.
 */
const DETERMINISTIC_STATUSES = new Set([401, 402, 403, 404]);

/** Some providers describe a dead balance in prose, with no useful status. */
const FUNDS_PATTERN = /insufficient (account )?(funds|balance|credits)|quota exceeded|no credit/i;

/** The reason to bench an account, or null when the failure is transient. */
export function classifyAccountFailure(err: unknown): string | null {
  const status = upstreamStatus(err);
  if (status !== null && DETERMINISTIC_STATUSES.has(status)) return `HTTP ${status}`;

  const message = String((err as { message?: unknown })?.message ?? err ?? "");
  if (FUNDS_PATTERN.test(message)) return "no funds";
  return null;
}

export function quarantineAccount(accountId: string, provider: string, reason: string): void {
  const window = ttlMs();
  const until = Date.now() + window;
  const existing = quarantined.get(accountId);
  // Log only NEW information: a burst of identical failures would otherwise fill
  // the log with the same line and hide everything else.
  if (!existing || existing.reason !== reason) {
    logger.warn(
      `Account ${provider}/${accountId} benched for ${Math.round(window / 1000)}s: ${reason}`,
    );
  }
  quarantined.set(accountId, { until, reason });
  // Tell the other replicas, so they do not each pay for the same dead account.
  publishBench({ accountId, reason, until });
  /*
   * And tell a human. A bench is the gateway deciding to stop using a credential,
   * which is exactly the kind of fact that should not wait for someone to notice
   * that one provider stopped appearing in the logs. The webhook is now the ONLY
   * outward sign of a bench: nothing in the dashboard or on `/healthz` reports one.
   *
   * Instance-level (no `userId`): the account is shared infrastructure, so this is
   * not one person's business. Deduped per account so a burst of failures does not
   * become a burst of alerts.
   */
  notify({
    type: "account.quarantined",
    userId: null,
    dedupeKey: accountId,
    payload: { accountId, provider, reason, benchedUntil: new Date(until).toISOString() },
  });
}

/** Whether this account is currently benched. Expired entries are purged here. */
export function isQuarantined(accountId: string): boolean {
  const entry = quarantined.get(accountId);
  if (!entry) return false;
  if (entry.until <= Date.now()) {
    quarantined.delete(accountId);
    return false;
  }
  return true;
}

/**
 * Split the pool into accounts worth trying and accounts currently benched.
 *
 * `usable` is never empty when `accounts` is not: the caller always gets
 * something to try (rule 2 above), so a fully benched pool degrades to the old
 * behaviour rather than failing instantly.
 */
export function partitionQuarantined<T extends { id: string }>(
  accounts: T[],
): { usable: T[]; skipped: T[] } {
  const usable: T[] = [];
  const skipped: T[] = [];
  for (const account of accounts) (isQuarantined(account.id) ? skipped : usable).push(account);
  if (usable.length === 0) return { usable: accounts, skipped: [] };
  return { usable, skipped };
}

/**
 * Apply a bench published by another replica.
 *
 * Deliberately NOT routed through `quarantineAccount`: that would log a second
 * time (the bench is the peer's finding, not a fresh failure) and re-publish it,
 * so two replicas would echo a bench back and forth.
 *
 * There is no "clear" counterpart. A bench is a TTL, and the only thing that
 * removes one early was the dashboard's clear button, which is gone: an operator
 * who has fixed a credential waits out the window (two minutes by default) or
 * restarts the process. That is why nothing here has to undo a peer's message.
 */
export function applyRemoteBench(message: BenchMessage): void {
  if (!message.accountId || typeof message.until !== "number") return;
  /*
   * Never SHORTEN a local bench. A peer's message can arrive after this replica
   * has itself just benched the same account for longer, and taking the smaller
   * expiry would bring a dead account back early.
   */
  const existing = quarantined.get(message.accountId);
  if (existing && existing.until >= message.until) return;
  if (message.until <= Date.now()) return;

  quarantined.set(message.accountId, {
    until: message.until,
    reason: message.reason ?? "benched by another replica",
  });
}

/** Start listening for peer benches. A no-op without REDIS_URL. */
export function startQuarantineSync(): void {
  startBenchListener(applyRemoteBench);
}
