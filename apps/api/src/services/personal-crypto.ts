import crypto from "node:crypto";

/*
 * Encryption for the personalization tables.
 *
 * What this protects: the text people write about themselves - instructions,
 * memories, knowledge entries, answer bodies, skill documents. The threat is a
 * database dump, a backup, a replica, or an operator with a SQL prompt. None of
 * those should yield readable personal notes.
 *
 * What this deliberately does NOT protect: the running API process. It holds
 * the key because it has to decrypt in order to build a prompt. That is the
 * whole trade of server-side encryption, and it is why the key comes from the
 * environment rather than from the database: a dump that contains both the rows
 * and the key is not encrypted at all.
 *
 * AES-256-GCM, because it authenticates as well as encrypts. A tampered row
 * fails to decrypt instead of returning plausible garbage, which matters when
 * the decrypted text is fed to a model as instructions.
 */

const ALGORITHM = "aes-256-gcm";
/** 12 bytes is the GCM-recommended nonce length; longer weakens the proof. */
const IV_BYTES = 12;
/** Marks the format, so a future scheme can be told apart from this one. */
const PREFIX = "v1";

/**
 * Read the key from the environment.
 *
 * Accepted as hex, base64, or any string long enough to be worth using; the
 * last case is stretched through SHA-256 so a human-typed passphrase still
 * produces a 32-byte key rather than a truncated one. A short secret is caught
 * here rather than at the first request, because a misconfigured key that only
 * fails when someone saves a memory is a bug nobody finds until it matters.
 */
function readKey(): Buffer | null {
  const raw = process.env.PERSONALIZATION_KEY ?? process.env.ENCRYPTION_KEY;
  if (!raw) return null;

  if (/^[0-9a-f]{64}$/i.test(raw)) return Buffer.from(raw, "hex");

  if (/^[A-Za-z0-9+/]{43}=?$/.test(raw)) {
    const decoded = Buffer.from(raw, "base64");
    if (decoded.length === 32) return decoded;
  }

  /*
   * Anything else is treated as a passphrase. This is not a KDF in the "slow,
   * salted, per-user" sense - there is one key for the whole instance and no
   * way to rotate it per row - so a weak passphrase is weak here. The check is
   * only that the input is long enough to be a deliberate secret rather than a
   * placeholder someone forgot to replace.
   */
  if (raw.length < 16) {
    throw new Error(
      "PERSONALIZATION_KEY is too short to be a secret. Use 32 random bytes as hex (openssl rand -hex 32).",
    );
  }
  return crypto.createHash("sha256").update(raw).digest();
}

let cached: Buffer | null | undefined;

/** The instance key, or null when personalization encryption is unconfigured. */
function key(): Buffer | null {
  if (cached === undefined) cached = readKey();
  return cached;
}

/**
 * Whether encryption is configured.
 *
 * Routes use this to refuse a write rather than storing personal text in the
 * clear. Failing closed is the point: the alternative silently downgrades every
 * row written before someone notices the missing environment variable.
 */
export function encryptionAvailable(): boolean {
  return key() !== null;
}

/**
 * Encrypt a value for storage, or pass null through.
 *
 * Empty strings are stored as null: "not set" and "set to nothing" should not
 * be two different rows that render identically.
 */
export function encrypt(plain: string | null | undefined): string | null {
  if (plain === null || plain === undefined) return null;
  if (plain === "") return null;

  const secret = key();
  if (!secret) {
    throw new Error(
      "PERSONALIZATION_KEY is not set, so personalization data cannot be encrypted.",
    );
  }

  const iv = crypto.randomBytes(IV_BYTES);
  const cipher = crypto.createCipheriv(ALGORITHM, secret, iv);
  const enc = Buffer.concat([cipher.update(plain, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();

  return [PREFIX, iv.toString("base64"), tag.toString("base64"), enc.toString("base64")].join(
    ":",
  );
}

/**
 * Decrypt a stored value.
 *
 * Returns the original text, or null when the input was null. A row that cannot
 * be decrypted throws rather than returning an empty string: a missing custom
 * instruction is indistinguishable from one that was never set, and silently
 * dropping what someone wrote is the worse failure.
 */
export function decrypt(stored: string | null | undefined): string | null {
  if (stored === null || stored === undefined) return null;

  const secret = key();
  if (!secret) {
    throw new Error(
      "PERSONALIZATION_KEY is not set, so personalization data cannot be decrypted.",
    );
  }

  const parts = stored.split(":");
  if (parts.length !== 4 || parts[0] !== PREFIX) {
    throw new Error("Stored personalization value is not in the expected format.");
  }

  const [, ivB64, tagB64, dataB64] = parts;
  const decipher = crypto.createDecipheriv(ALGORITHM, secret, Buffer.from(ivB64, "base64"));
  decipher.setAuthTag(Buffer.from(tagB64, "base64"));

  return Buffer.concat([
    decipher.update(Buffer.from(dataB64, "base64")),
    decipher.final(),
  ]).toString("utf8");
}

/** Decrypt-or-null, for read paths that must not fail a whole list on one row. */
export function decryptSafe(stored: string | null | undefined): string | null {
  try {
    return decrypt(stored);
  } catch {
    return null;
  }
}
