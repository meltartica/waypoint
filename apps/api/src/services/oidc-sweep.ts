/**
 * Housekeeping for the SSO flow tables (T3-4).
 *
 * Both rows are short-lived and single-use, so an unswept table is not a storage
 * problem - it is a replay window. An expired `OidcState` that still exists is a state an
 * attacker can keep presenting, and a used `LoginTicket` that is never removed is a
 * credential-shaped row sitting in the database. The sweep exists for those two reasons,
 * not for tidiness.
 */
import { sweepOidcState } from "./oidc.js";
import { withLease } from "./lease.js";

/**
 * How long the sweep lease is held. Two deletes; the TTL only has to cover a slow
 * database, and `withLease` renews while it runs.
 */
const LEASE_TTL_MS = 10 * 60_000;

let timer: ReturnType<typeof setInterval> | null = null;

export function startOidcSweep(): void {
  const minutes = Number(process.env.OIDC_SWEEP_MINUTES ?? 15);
  if (!Number.isFinite(minutes) || minutes <= 0) return;
  if (timer) return;
  /*
   * Leased, because these two rows are security-relevant: a sweep that runs twice
   * concurrently would have both processes read a state row and both believe they
   * deleted it. The delete is idempotent, but the lease makes the replay window's
   * closing a single fact instead of a race that happens to be benign.
   */
  const run = () => {
    void withLease("oidc-sweep", LEASE_TTL_MS, () => sweepOidcState()).catch(() => {});
  };
  run();
  timer = setInterval(run, minutes * 60_000);
  timer.unref?.();
}
