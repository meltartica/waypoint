import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";

/*
 * Time-based one-time passwords, implemented here rather than pulled in.
 *
 * RFC 6238 is about forty lines once base32 is available, and this gateway already
 * runs a dependency audit on every provider adapter. Adding a TOTP package for one
 * endpoint buys nothing but another supply-chain surface and another transitive
 * dependency to keep current - and the algorithm is frozen, so there is no version
 * of it to keep up with.
 *
 * What it MUST get right, because a mistake here fails open or locks people out:
 *
 * - **HMAC-SHA1 over the counter, not the time.** The counter is `floor(unix / 30)`
 *   encoded as a big-endian 64-bit integer. Hashing the timestamp instead is the
 *   classic error and produces codes that never match a standard authenticator app.
 * - **Dynamic truncation** takes the low 4 bits of the last byte as an offset into
 *   the digest, reads 4 bytes there, and masks off the sign bit.
 * - **The comparison is constant time.** A one-time password is short and online,
 *   but an early-exit compare still leaks how much of a guess was right.
 * - **A window of +/-1 step.** Phone and server clocks drift; without it a code is
 *   rejected in the last seconds of its step for no reason the user can see.
 */

/** RFC 4648 base32 alphabet, uppercase, no padding (what every authenticator emits). */
const ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

/** How long one code is valid. 30 seconds is what RFC 6238 specifies and what apps assume. */
export const STEP_SECONDS = 30;

/** How many steps either side of "now" are accepted, for clock drift. */
export const DEFAULT_WINDOW = 1;

/**
 * Encode bytes as unpadded base32.
 *
 * Unpadded because the `otpauth://` URI is read by authenticator apps that compare
 * the secret character for character, and a trailing `=` in a query parameter
 * round-trips through enough URL handling to be a real source of "invalid secret".
 */
export function base32Encode(bytes: Uint8Array): string {
  let bits = 0;
  let value = 0;
  let output = "";
  for (const byte of bytes) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      output += ALPHABET[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) {
    output += ALPHABET[(value << (5 - bits)) & 31];
  }
  return output;
}

/**
 * Decode unpadded base32 back to bytes, or null if it is not base32 at all.
 *
 * Lenient about the things a human introduces when typing a secret by hand: case,
 * spaces, and padding. Strict about everything else, because a secret that decodes
 * to the wrong bytes produces codes that are simply always wrong, and the user has
 * no way to tell that from a clock problem.
 */
export function base32Decode(input: string): Uint8Array | null {
  const cleaned = input.toUpperCase().replace(/[\s-]/g, "").replace(/=+$/, "");
  if (cleaned.length === 0) return null;

  let bits = 0;
  let value = 0;
  const bytes: number[] = [];
  for (const char of cleaned) {
    const index = ALPHABET.indexOf(char);
    if (index === -1) return null;
    value = (value << 5) | index;
    bits += 5;
    if (bits >= 8) {
      bytes.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return new Uint8Array(bytes);
}

/** A fresh 160-bit secret, the length RFC 4226 recommends for HMAC-SHA1. */
export function generateSecret(bytes = 20): string {
  return base32Encode(randomBytes(bytes));
}

/**
 * The code for one specific counter value.
 *
 * Exported because a test needs to assert against published RFC 6238 vectors, which
 * name counters and not wall-clock times.
 */
export function codeForCounter(secret: Uint8Array, counter: number): string {
  const buffer = Buffer.alloc(8);
  // Big-endian 64-bit. `writeBigUInt64BE` rather than two 32-bit halves, because the
  // halves are where a sign or endianness bug hides.
  buffer.writeBigUInt64BE(BigInt(counter));

  const digest = createHmac("sha1", secret).update(buffer).digest();

  const offset = digest[digest.length - 1] & 0x0f;
  const binary =
    ((digest[offset] & 0x7f) << 24) |
    ((digest[offset + 1] & 0xff) << 16) |
    ((digest[offset + 2] & 0xff) << 8) |
    (digest[offset + 3] & 0xff);

  return String(binary % 1_000_000).padStart(6, "0");
}

/** The counter a moment in time belongs to. */
export function counterAt(epochMs: number): number {
  return Math.floor(epochMs / 1000 / STEP_SECONDS);
}

/**
 * The code a secret produces right now.
 *
 * Takes the secret as base32 text, because that is the only form it is ever stored
 * or displayed in; a caller holding bytes can use `codeForCounter` directly.
 */
export function currentCode(secretBase32: string, epochMs = Date.now()): string | null {
  const secret = base32Decode(secretBase32);
  if (!secret) return null;
  return codeForCounter(secret, counterAt(epochMs));
}

/** Strip the spaces a user reads off their phone screen in groups of three. */
function normaliseCode(code: string): string {
  return code.replace(/\s/g, "");
}

/**
 * Verify a submitted code against a secret, within +/- `window` steps.
 *
 * Returns false rather than throwing for every failure shape - a malformed secret,
 * a code of the wrong length, a non-numeric code - because at the call site there is
 * exactly one thing to tell the user ("that code is not valid right now") and a
 * stack of error branches would all be answered identically.
 */
export function verifyCode(
  secretBase32: string,
  code: string,
  opts: { epochMs?: number; window?: number } = {},
): boolean {
  const secret = base32Decode(secretBase32);
  if (!secret) return false;

  const submitted = normaliseCode(code);
  if (!/^\d{6}$/.test(submitted)) return false;

  const counter = counterAt(opts.epochMs ?? Date.now());
  const window = opts.window ?? DEFAULT_WINDOW;
  const expected = Buffer.from(submitted, "utf8");

  let matched = false;
  for (let offset = -window; offset <= window; offset += 1) {
    const candidate = Buffer.from(codeForCounter(secret, counter + offset), "utf8");
    /*
     * No early exit: every step in the window is compared, and `matched` is only
     * OR-ed. Returning on the first hit would make the loop's duration depend on
     * WHERE in the window the code was found.
     */
    if (candidate.length === expected.length && timingSafeEqual(candidate, expected)) {
      matched = true;
    }
  }
  return matched;
}

/**
 * The URI an authenticator app consumes.
 *
 * The label is `Waypoint:<email>` and the issuer appears **twice** on purpose: as a
 * path prefix (which is what the spec asks for and what older apps read) and as the
 * `issuer` parameter (which is what newer apps read). Omitting either leaves some
 * app showing a bare email address with no indication of which service it belongs
 * to - and the email is the only thing the user has to disambiguate it by.
 *
 * The secret is NOT URL-encoded: base32 is already `[A-Z2-7]`, so encoding it would
 * only add `%` escapes that some apps fail to decode.
 */
export function otpauthUrl(secretBase32: string, account: string, issuer = "Waypoint"): string {
  const label = `${issuer}:${account}`;
  const params = new URLSearchParams({ secret: secretBase32, issuer });
  return `otpauth://totp/${encodeURIComponent(label)}?${params.toString()}`;
}

/**
 * Backup codes: ten single-use strings, in a form a person will actually write down.
 *
 * Grouped `xxxxx-xxxxx` from an unambiguous alphabet. The alphabet excludes `O`,
 * `0`, `I`, `1` and `L`, because a code that is misread once is a code the user
 * believes is broken, and there is no way to tell a typo from a used code.
 */
const BACKUP_ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";

export function generateBackupCodes(count = 10): string[] {
  const codes: string[] = [];
  for (let i = 0; i < count; i += 1) {
    const raw = randomBytes(10);
    let text = "";
    for (let j = 0; j < 10; j += 1) {
      text += BACKUP_ALPHABET[raw[j] % BACKUP_ALPHABET.length];
    }
    codes.push(`${text.slice(0, 5)}-${text.slice(5)}`);
  }
  return codes;
}

/** Compare a submitted backup code without leaking which character was wrong. */
export function backupCodeMatches(stored: string, submitted: string): boolean {
  const a = Buffer.from(stored.toUpperCase().replace(/[\s-]/g, ""), "utf8");
  const b = Buffer.from(submitted.toUpperCase().replace(/[\s-]/g, ""), "utf8");
  return a.length === b.length && a.length > 0 && timingSafeEqual(a, b);
}
