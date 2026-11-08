/**
 * What this process is for.
 *
 * The image can do three jobs and a container picks one. The split exists because
 * they scale differently, not because they are separate programs:
 *
 *   - `api` serves HTTP. It is REPLICABLE, because every piece of state it holds is
 *     either in Postgres or in a per-replica cache that only needs to be right
 *     about itself (the prompt cache, the catalog cache, the quarantine set).
 *   - `worker` runs the timers: due tasks, the price snapshot, session cleanup,
 *     credential warnings, SSO sweep. It is SINGLE, because these are side effects
 *     (a charge, a webhook) that must happen once no matter how many API replicas
 *     exist. Each timer also takes a Redis lease, so a second worker is safe rather
 *     than merely unlikely.
 *   - `all` does both, which is what `bun run dev` gets when nothing is set, and
 *     what every single-container install keeps doing.
 *
 * The default is `all` on purpose: an unset variable must not silently remove the
 * task scheduler, because the symptom of that is not an error, it is scheduled
 * tasks quietly never running.
 */
export type ProcessRole = "api" | "worker" | "all";

export function processRole(): ProcessRole {
  const raw = process.env.WAYPOINT_ROLE?.trim().toLowerCase();
  if (!raw) return "all";
  if (raw === "api" || raw === "worker" || raw === "all") return raw;
  console.warn(
    `WAYPOINT_ROLE="${process.env.WAYPOINT_ROLE}" is not one of api, worker or all. ` +
      "Running everything in this process, which is the safe reading of an unrecognised role.",
  );
  return "all";
}

/** Does this process answer requests? */
export function servesHttp(role: ProcessRole): boolean {
  return role === "api" || role === "all";
}

/** Does this process own the timers? */
export function runsBackgroundWork(role: ProcessRole): boolean {
  return role === "worker" || role === "all";
}
