/**
 * The routing pool: which accounts may serve a model, and what an attempt costs them.
 *
 * Split out of `provider.ts`, which owns the request pipeline - this file owns one decision (who is
 * eligible) and one bookkeeping rule (when a failure is deterministic enough to bench an account). The
 * two are read together and change together, and keeping them here is what lets the pipeline stay a
 * pipeline.
 */
import { logger } from "@waypoint/utils";
import { classifyAccountFailure, partitionQuarantined, quarantineAccount } from "./account-health.js";
import { unavailableModels } from "./account-model-check.js";
import type { RouteObserver } from "@waypoint/adapters";

/**
 * Narrow the routing pool to accounts that actually list the requested model.
 *
 * The router walks accounts **in order** and only moves on when one FAILS, so a
 * model that most accounts do not serve paid the full cost of every wrong
 * attempt first. Measured on a real request: codex 400, opencode_zen 403,
 * mistral 400, groq 404 — and with `maxRetries: 2` plus 500ms→1000ms backoff
 * each, that was **~10 seconds before the working provider was even contacted**.
 * The stream itself was fine; the entire wait happened before it started, which
 * is why reasoning appeared to arrive only once the reply had finished. Cutting
 * it took first-token latency from 11.2s to 2.3s.
 *
 * **Filtered, and deliberately so.** Hoisting the capable account to the front does NOT work:
 * `orderAccounts` under `round_robin` rotates by a cursor, so a hoisted account lands at the BACK.
 *
 * The accounts dropped here provably cannot serve the model: they answered
 * 400/403/404, not a transient error, so retrying them buys only the wait. The
 * cost of the trade is that a STALE synced list could hide an account that would
 * have worked; that surfaces as a clear provider error rather than a wrong
 * answer, and the sync keeps those lists current.
 *
 * When nothing claims the model the full pool is used, so an unsynced or
 * freshly-added model routes exactly as it did before.
 */
export function capableAccounts<T extends { models: unknown; modelChecks?: unknown }>(accounts: T[], model: string): T[] {
  // A model an account REFUSED (`account-model-check.ts`) is not routed to it, and if every claimant
  // refused it the pool is EMPTY - not the "nothing claims this id" fallback, which would retry a model
  // the provider said it no longer serves.
  const listed = accounts.filter((a) => Array.isArray(a.models) && (a.models as string[]).includes(model));
  const capable = listed.filter((a) => !unavailableModels(a.modelChecks).has(model));
  if (capable.length === 0 && listed.length > 0) return [];
  if (capable.length === 0 || capable.length === accounts.length) return accounts;

  logger.debug(
    `Routing ${model}: ${capable.length}/${accounts.length} account(s) list it; skipping the rest.`,
  );
  return capable;
}

/**
 * Per-request routing bookkeeping, recorded on the `requests` row.
 *
 * `attempts > 1` means the gateway paid an upstream round trip it did not want,
 * and `quarantinedSkips > 0` means it avoided one. Both are in the request log
 * rather than only in container logs, because a dead account used to be visible
 * nowhere else: the row said `200 success` while a quarter-second of latency and
 * a wasted call sat behind it.
 */
export interface RoutingStats {
  attempts: number;
  quarantinedSkips: number;
  /** The provider of the last account that failed, for an accurate failure row. */
  lastFailureProvider?: string;
}

/**
 * The pool this request may actually try: capable of serving the model, and not
 * currently benched.
 *
 * Order matters between the two narrowings. `capableAccounts` can return the FULL
 * pool (when no account claims the model), and the quarantine filter then applies
 * to all of it; doing it the other way round would let a benched account back in
 * through that fallback.
 */
export function routableAccounts<T extends { id: string; models: unknown; modelChecks?: unknown }>(
  accounts: T[],
  model: string,
  stats: RoutingStats,
): T[] {
  const capable = capableAccounts(accounts, model);
  /*
   * Nothing can serve it because every account that claims it REFUSED it (`account-model-check.ts`).
   * Said plainly instead of "all providers exhausted": the gateway knows the reason, and an operator
   * reading "exhausted" would go looking for a network fault that is really a retired model id.
   */
  if (capable.length === 0) {
    throw new Error(
      `No account can serve ${model}: every provider listing it refused the model. Re-check the account's models, or pick another model.`,
    );
  }
  const { usable, skipped } = partitionQuarantined(capable);
  stats.quarantinedSkips += skipped.length;
  return usable;
}

/**
 * Records attempts, and benches accounts whose failure is deterministic.
 *
 * The discount is measured, not theoretical: `opencode_zen` was answering
 * "Insufficient account funds" on roughly every other request, and each one cost
 * an upstream round trip before a funded account was reached.
 */
export function routingObserver(stats: RoutingStats): RouteObserver {
  return {
    onAttempt: () => {
      stats.attempts++;
    },
    onFailure: (account, err) => {
      stats.lastFailureProvider = account.provider;
      const reason = classifyAccountFailure(err);
      // Transient failures (429, 5xx, timeouts) deliberately do NOT bench the
      // account; see account-health.ts.
      if (reason) quarantineAccount(account.id, account.provider, reason);
    },
  };
}
