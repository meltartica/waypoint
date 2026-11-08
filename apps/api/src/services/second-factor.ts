import { Prisma } from "@prisma/client";
import { prisma } from "./prisma.js";
import { generateBackupCodes, verifyCode } from "./totp.js";

/*
 * The second factor, in one place.
 *
 * `routes/account.ts` and `routes/auth.ts` both need to check a code, and they must
 * agree on exactly what counts as valid - a login that accepts a code the setup step
 * would reject is worse than either behaviour on its own. The reads and writes are
 * here rather than in the routes for the same reason: the rules about WHEN the
 * requirement may flip are the security-relevant part, and they should not be
 * duplicated.
 *
 * Two decisions worth stating, because both go against the obvious implementation:
 *
 * 1. **Enabling 2FA requires a working code first.** Setup writes a secret, and only a
 *    code generated from that secret switches the requirement on. Without the proof,
 *    a mis-scanned secret would lock the user out of the account they are configuring
 *    - and the mistake is invisible until the next sign-in, by which time they cannot
 *    get in to fix it.
 * 2. **Disabling requires a code too.** Otherwise anyone who finds a browser already
 *    signed in - or walks up to an unlocked laptop - can remove the second factor
 *    before setting their own password. The point of a second factor is that a live
 *    session is not sufficient authority to remove it.
 */

/** How many single-use recovery codes a new setup receives. */
const BACKUP_CODE_COUNT = 10;

export interface TwoFactorState {
  enabled: boolean;
  hasSecret: boolean;
  backupCodesLeft: number;
}

/** What the Account page is told about 2FA. Never includes the secret. */
export function describeSecondFactor(user: {
  twoFactorEnabled: boolean;
  twoFactorSecret: string | null;
  twoFactorBackupCodes: unknown;
}): TwoFactorState {
  return {
    enabled: user.twoFactorEnabled,
    hasSecret: user.twoFactorSecret != null,
    backupCodesLeft: readBackupCodes(user.twoFactorBackupCodes).length,
  };
}

/**
 * The stored recovery codes, defensively.
 *
 * The column is JSON, so anything could be in it - a string, an object, a null from a
 * hand-written row. A caller that assumed `string[]` and iterated would throw inside a
 * sign-in, so the shape is normalised here and every reader goes through this.
 */
export function readBackupCodes(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((entry): entry is string => typeof entry === "string");
}

/** A TOTP code check, with the window from `totp.ts`. */
export function verifySecondFactor(secretBase32: string, submitted: string): boolean {
  return verifyCode(secretBase32, submitted);
}

/**
 * Begin setup: mint a secret and store it WITHOUT enabling the requirement.
 *
 * Overwriting an existing secret is allowed on purpose. Someone who lost their phone
 * and their recovery codes cannot sign in to reach this endpoint at all, so the case
 * that matters is a user who is signed in and wants to move to a new device - and for
 * them, re-running setup and confirming once is the whole recovery path. Requiring a
 * disable first would mean the old secret had to be produced to obtain a new one,
 * which is the thing they no longer have.
 *
 * When 2FA is ALREADY enabled, the old setup is finished and re-running it must not
 * quietly switch the requirement off, so `twoFactorEnabled` is left alone here. The
 * caller proves the new secret, then `enable` finalises it.
 */
export async function beginTwoFactorSetup(
  userId: string,
  secret: string,
): Promise<void> {
  await prisma.user.update({
    where: { id: userId },
    data: { twoFactorSecret: secret },
  });
}

/**
 * Finish setup: the submitted code proves the secret was read correctly.
 *
 * Returns the recovery codes on success (the only time they are ever readable) and
 * null on a wrong code, so the route can answer 400 without a second query.
 */
export async function enableTwoFactor(userId: string, code: string): Promise<string[] | null> {
  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: { twoFactorSecret: true },
  });
  if (!user?.twoFactorSecret) return null;
  if (!verifyCode(user.twoFactorSecret, code)) return null;

  /*
   * Codes are regenerated on every successful enable, not preserved.
   *
   * A setup that starts over is a setup where the old codes may have been written down
   * or photographed somewhere the user no longer controls, and the new enable is the
   * moment to invalidate them. Keeping them would mean codes from a previous device
   * kept working.
   */
  const codes = generateBackupCodes(BACKUP_CODE_COUNT);
  await prisma.user.update({
    where: { id: userId },
    data: { twoFactorEnabled: true, twoFactorBackupCodes: codes },
  });
  return codes;
}

/**
 * Switch 2FA off, having proved a code.
 *
 * The secret and the recovery codes are CLEARED rather than left in place. A disabled
 * account holding a usable secret is a secret that can be re-enabled by anyone who
 * reads the column, and the column is the one thing a database dump exposes. Returning
 * the account to "no second factor at all" is what the switch claims.
 *
 * A recovery code is an accepted proof, because the alternative is a user whose phone
 * died and who cannot switch off a factor they can no longer produce.
 */
export async function disableTwoFactor(
  userId: string,
  code: string,
): Promise<"ok" | "no-secret" | "invalid"> {
  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: { twoFactorSecret: true, twoFactorBackupCodes: true },
  });
  if (!user?.twoFactorSecret) return "no-secret";

  const viaTotp = verifyCode(user.twoFactorSecret, code);
  if (!viaTotp) {
    const spent = await consumeBackupCode(userId, user.twoFactorBackupCodes, code);
    if (!spent) return "invalid";
  }

  await prisma.user.update({
    where: { id: userId },
    data: {
      twoFactorEnabled: false,
      // Prisma distinguishes JSON null from database NULL; the column is meant to be
      // genuinely empty, so `DbNull` is the correct one.
      twoFactorSecret: null,
      twoFactorBackupCodes: Prisma.DbNull,
    },
  });
  return "ok";
}

/**
 * Spend a recovery code, if it matches one.
 *
 * The code is REMOVED from the array as it is used, so a code cannot be replayed. That
 * is the entire value of calling them single-use: a recovery code that keeps working
 * is a long-lived password that the user believes is one-shot.
 *
 * The returned `left` count is what lets the sign-in response warn that the last code
 * has just been spent - otherwise a user discovers the shortage at the moment they
 * have no other way in.
 */
export async function consumeBackupCode(
  userId: string,
  stored: unknown,
  submitted: string,
): Promise<{ left: number } | null> {
  const codes = readBackupCodes(stored);
  if (codes.length === 0) return null;

  const match = codes.find((candidate) => backupCodeEquals(candidate, submitted));
  if (!match) return null;

  const remaining = codes.filter((candidate) => candidate !== match);
  await prisma.user.update({
    where: { id: userId },
    // Always an array, so an emptied list is `[]` rather than a JSON null: the
    // difference between "no codes left" and "never had any" is worth preserving.
    data: { twoFactorBackupCodes: remaining },
  });
  return { left: remaining.length };
}

/**
 * Compare two recovery codes.
 *
 * Not `timingSafeEqual`, unlike the TOTP path. A recovery code is TEN characters and
 * the comparison happens against a local array with no early exit at the database, so
 * the timing signal is far below the noise of the request itself; what matters here is
 * the normalisation, because people type hyphenated codes with the hyphen, without it,
 * in lower case and with a space in the middle.
 */
function backupCodeEquals(stored: string, submitted: string): boolean {
  const a = stored.toUpperCase().replace(/[\s-]/g, "");
  const b = submitted.toUpperCase().replace(/[\s-]/g, "");
  return a.length > 0 && a === b;
}
