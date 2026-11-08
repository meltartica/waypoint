/**
 * Per-key usage (T3-3).
 *
 * Rotating a credential is only safe if you can see what it is doing: a key is retired
 * either because it leaked (and then its traffic should stop) or because it is stale (and
 * then its traffic should have moved elsewhere first). Both decisions need the same
 * number - what does this key actually account for - and the `requests` table has carried
 * `gateway_key_id` with an index since Tier 1, so this is one grouped read.
 *
 * The window defaults to the current month, matching the statement's frame, and a key
 * that has never been used is reported with zeroes rather than omitted: a list that
 * silently drops unused keys is a list you cannot audit.
 */
import { Prisma } from "@prisma/client";
import { prisma } from "./prisma.js";

export interface KeyUsageRow {
  keyId: string;
  name: string;
  keyPrefix: string;
  active: boolean;
  requests: number;
  input: number;
  output: number;
  cost: number;
  unpriced: number;
  failed: number;
  lastUsedAt: string | null;
  /** Present while a rotation's grace window is open. */
  previousKeyPrefix: string | null;
  previousKeyExpiresAt: string | null;
  rotatedAt: string | null;
}

export interface KeyUsagePayload {
  from: string;
  to: string;
  keys: KeyUsageRow[];
  /** Keys whose old credential is still accepted, so the window can be closed. */
  inGrace: number;
  /** True when the list covers every user (the caller holds `usage.viewAll`). */
  instance: boolean;
}

export async function keyUsage(opts: {
  userId: string | null;
  from: Date;
  to: Date;
}): Promise<KeyUsagePayload> {
  const scope = opts.userId === null ? Prisma.sql`TRUE` : Prisma.sql`k.user_id = ${opts.userId}::text`;

  /*
   * LEFT JOIN so a key with no traffic in the window still appears, and the aggregate is
   * over the WINDOW only - a key that spent heavily last month and nothing this month
   * must read as zero here, because that is the question "is this key still in use".
   */
  const rows = await prisma.$queryRaw<
    {
      id: string;
      name: string;
      key_prefix: string;
      active: boolean;
      requests: number;
      input: number;
      output: number;
      cost: number;
      unpriced: number;
      failed: number;
      last_used_at: Date | null;
      previous_key_prefix: string | null;
      previous_key_expires_at: Date | null;
      rotated_at: Date | null;
    }[]
  >`
    SELECT k.id, k.name, k.key_prefix, k.active, k.last_used_at,
           k.previous_key_prefix, k.previous_key_expires_at, k.rotated_at,
           count(r.id)::int AS requests,
           coalesce(sum(r.input_tokens), 0)::int AS input,
           coalesce(sum(r.output_tokens), 0)::int AS output,
           coalesce(sum(r.cost), 0)::float8 AS cost,
           count(r.id) FILTER (WHERE r.unpriced)::int AS unpriced,
           count(r.id) FILTER (WHERE r.status <> 'success')::int AS failed
    FROM gateway_keys k
    LEFT JOIN requests r
      ON r.gateway_key_id = k.id AND r.timestamp >= ${opts.from} AND r.timestamp < ${opts.to}
    WHERE ${scope}
    GROUP BY k.id, k.name, k.key_prefix, k.active, k.last_used_at,
             k.previous_key_prefix, k.previous_key_expires_at, k.rotated_at
    ORDER BY cost DESC, k.created_at DESC
  `;

  const now = Date.now();
  const keys: KeyUsageRow[] = rows.map((row) => ({
    keyId: row.id,
    name: row.name,
    keyPrefix: row.key_prefix,
    active: row.active,
    requests: Number(row.requests),
    input: Number(row.input),
    output: Number(row.output),
    cost: Number(row.cost),
    unpriced: Number(row.unpriced),
    failed: Number(row.failed),
    lastUsedAt: row.last_used_at ? row.last_used_at.toISOString() : null,
    previousKeyPrefix: row.previous_key_prefix,
    previousKeyExpiresAt: row.previous_key_expires_at ? row.previous_key_expires_at.toISOString() : null,
    rotatedAt: row.rotated_at ? row.rotated_at.toISOString() : null,
  }));

  return {
    from: opts.from.toISOString(),
    to: opts.to.toISOString(),
    keys,
    inGrace: keys.filter((k) => k.previousKeyExpiresAt && new Date(k.previousKeyExpiresAt).getTime() > now).length,
    instance: opts.userId === null,
  };
}

/** Close a grace window early, or extend it - the two things an operator asks for. */
export async function setGraceWindow(keyId: string, expiresAt: Date | null): Promise<Date | null> {
  const updated = await prisma.gatewayKey.update({
    where: { id: keyId },
    data: {
      // Clearing the window must also clear the digest: an accepted credential with no
      // expiry would never stop being accepted, which is the opposite of revoking.
      ...(expiresAt === null ? { previousKeyPrefix: null, previousKeyHash: null, previousKeyExpiresAt: null } : { previousKeyExpiresAt: expiresAt }),
    },
    select: { previousKeyExpiresAt: true },
  });
  return updated.previousKeyExpiresAt;
}
