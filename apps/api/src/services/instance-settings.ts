import { prisma } from "./prisma.js";

/**
 * Instance settings: the operational knobs, stored in the database.
 *
 * ## Why this exists
 *
 * Every tunable in this gateway was a module-level constant or an environment variable, so
 * changing one meant editing code or recreating a container - and the value a running
 * gateway was actually using was invisible from the dashboard. A session lifetime, a
 * quarantine window, a web-search timeout: all of them were decided at build time by
 * whoever last touched the file.
 *
 * Here they are declared ONCE, with a type, a default and a bound, and read from
 * `system_settings`. The declaration is the contract: an unknown key cannot be written, a
 * value outside its bounds is rejected rather than clamped, and a stored value that has
 * become malformed falls back to the default instead of taking the server down.
 *
 * ## What deliberately stays in code
 *
 * "Everything in the database" is not the same as "nothing in code". These remain constants
 * on purpose, and the distinction is worth keeping:
 *
 * - **Protocol and format facts** - the MCP protocol version, the models.dev URL, the OAuth
 *   endpoints, an SSE newline. They are not preferences; changing one is a code change with
 *   a matching test, and a settings row that could silently mis-version a protocol would be
 *   a foot-gun rather than a feature.
 * - **Algorithmic constants** - the opaque-token unit scale, the JSON `\0` separator in a
 *   cache key. Changing these changes the meaning of data already stored.
 * - **Secrets** - `JWT_SECRET` and provider credentials belong in the environment or the
 *   encrypted `Account` rows. A signing secret in a world-readable settings table would be
 *   a downgrade, so it is not offered here even though it is "configuration".
 *
 * ## Precedence
 *
 * A stored row wins. With no row, the setting's default is used, and where a setting has an
 * existing environment variable that variable seeds the default - so an install configured
 * by env keeps working, and the database becomes the place to change it afterwards.
 *
 * ## Why reads are synchronous
 *
 * Hot paths need these values where an `await` is not possible or not worth it: `jwt.sign`
 * takes `expiresIn` synchronously, and a policy check cannot become async for a number. So
 * the whole table is loaded once into memory (`loadInstanceSettings`), refreshed on write
 * and on a timer, and `setting()` reads the snapshot. The failure mode of a stale snapshot
 * is a setting taking effect a few seconds late, which is the right trade for a value that
 * is read on every request.
 */

export type SettingType = "duration" | "number" | "boolean" | "string";

/**
 * A setting's declaration.
 *
 * `default` may be a function so a setting can inherit an existing environment variable
 * without that variable being read at import time (which would freeze it for the process
 * and make it untestable).
 */
export interface SettingDefinition {
  key: string;
  type: SettingType;
  /** Human label for the dashboard. */
  label: string;
  /** Group used to organise the UI. */
  group: string;
  /** One line on what this actually changes, shown under the field. */
  description: string;
  default: string | number | boolean | (() => string | number | boolean);
  /** For `duration`: the unit the value is DISPLAYED in. Storage and validation are ms. */
  unit?: "ms" | "s" | "m" | "h" | "d";
  /*
   * Bounds are in the same unit the value is VALIDATED in, which for a duration is
   * milliseconds - not the display unit.
   *
   * Mixing the two is not hypothetical: the first version of this registry declared the
   * session lifetimes in hours and days while validation compared milliseconds, so the
   * default `24h` (86,400,000) was rejected for exceeding a maximum of `720` and both
   * session settings were unchangeable. The suite catches it because it asserts that every
   * declared default passes its own validation, which is the state every fresh install is in.
   */
  min?: number;
  max?: number;
}

/**
 * The registry.
 *
 * Adding a setting means adding an entry here and reading it with `setting()`; there is no
 * second list to keep in sync, and the API and UI are generated from this object.
 */
export const SETTINGS: Record<string, SettingDefinition> = {
  "auth.accessTokenTtl": {
    key: "auth.accessTokenTtl",
    type: "duration",
    unit: "h",
    label: "Access token lifetime",
    group: "Sessions",
    description: "How long a dashboard session's access token stays valid before it is renewed.",
    default: "24h",
    min: 3_600_000,
    max: 2_592_000_000,
  },
  "auth.refreshTokenTtl": {
    key: "auth.refreshTokenTtl",
    type: "duration",
    unit: "d",
    label: "Refresh token lifetime",
    group: "Sessions",
    description: "How long a session can renew itself before the user has to sign in again.",
    default: "7d",
    min: 86_400_000,
    max: 31_536_000_000,
  },
  "auth.sessionRetention": {
    key: "auth.sessionRetention",
    type: "duration",
    unit: "d",
    label: "Session history retention",
    group: "Sessions",
    description:
      "How long a sign-in stays visible on the Account page after it happens. Set it to 0 to keep every record.",
    // Longer than the refresh token's 7 days on purpose: the point of the list is to
    // be able to look back at a sign-out after the session itself has expired.
    default: "90d",
    min: 0,
    // 365 days: the ceiling has to clear the 90d default, or the default fails its own validation.
    max: 31_536_000_000,
  },
  "accounts.quarantineMs": {
    key: "accounts.quarantineMs",
    type: "duration",
    unit: "ms",
    label: "Account quarantine",
    group: "Accounts",
    description: "How long an account is benched after repeated provider failures.",
    default: () => Number(process.env.ACCOUNT_QUARANTINE_MS ?? 120_000),
    min: 1_000,
    max: 86_400_000,
  },
  /*
   * `routing.maxRetries` is deliberately NOT a setting.
   *
   * It reads like an operational knob, but the value it would replace is
   * `MAX_RETRIES_LIMIT`, which bounds what the routing configuration may ASK FOR - a
   * validation invariant of that config, not a runtime preference. Exposing it would let an
   * operator raise the limit that exists to stop a misconfiguration from fanning one request
   * across every account, which is the opposite of what a setting is for.
   */
  "routing.latencyTtlMs": {
    key: "routing.latencyTtlMs",
    type: "duration",
    unit: "ms",
    label: "Latency memory",
    group: "Routing",
    description: "How long a measured provider latency keeps influencing cost and latency ordering.",
    default: 60_000,
    min: 1_000,
    max: 3_600_000,
  },
  "gateway.maxInflight": {
    key: "gateway.maxInflight",
    type: "number",
    label: "Concurrent requests",
    group: "Gateway",
    description: "Generation requests allowed in flight at once. 0 means no limit.",
    default: () => Number(process.env.GATEWAY_MAX_INFLIGHT ?? 0),
    min: 0,
    max: 10_000,
  },
  "gateway.maxBodyMb": {
    key: "gateway.maxBodyMb",
    type: "number",
    label: "Maximum request size (MB)",
    group: "Gateway",
    description: "Requests larger than this are refused before the body is read.",
    default: () => Number(process.env.GATEWAY_MAX_BODY_MB ?? 25),
    min: 1,
    max: 512,
  },
  "webSearch.timeoutMs": {
    key: "webSearch.timeoutMs",
    type: "duration",
    unit: "ms",
    label: "Web search timeout",
    group: "Web search",
    description: "How long to wait for the search backend before giving up.",
    default: 12_000,
    min: 500,
    max: 120_000,
  },
  "webSearch.maxResults": {
    key: "webSearch.maxResults",
    type: "number",
    label: "Web search results",
    group: "Web search",
    description: "How many results are fed back to the model.",
    default: 8,
    min: 1,
    max: 50,
  },
  "webhooks.expiryWindowMs": {
    key: "webhooks.expiryWindowMs",
    type: "duration",
    unit: "h",
    label: "Webhook replay window",
    group: "Webhooks",
    description: "How long a signed webhook delivery stays acceptable, which bounds replay.",
    default: "24h",
    min: 60_000,
    max: 604_800_000,
  },
  "oidc.metadataTtlMs": {
    key: "oidc.metadataTtlMs",
    type: "duration",
    unit: "ms",
    label: "OIDC metadata cache",
    group: "Single sign-on",
    description: "How long the provider's discovery document is reused.",
    default: 3_600_000,
    min: 60_000,
    max: 86_400_000,
  },
  "oidc.jwksTtlMs": {
    key: "oidc.jwksTtlMs",
    type: "duration",
    unit: "ms",
    label: "OIDC key cache",
    group: "Single sign-on",
    description: "How long signing keys are reused. A shorter window follows a rotation sooner.",
    default: 1_800_000,
    min: 60_000,
    max: 86_400_000,
  },
  "oidc.ticketTtlMs": {
    key: "oidc.ticketTtlMs",
    type: "duration",
    unit: "ms",
    label: "SSO ticket lifetime",
    group: "Single sign-on",
    description: "How long the single-use ticket from the callback stays exchangeable.",
    default: 60_000,
    min: 5_000,
    max: 600_000,
  },
  "prices.syncIntervalHours": {
    key: "prices.syncIntervalHours",
    type: "number",
    label: "Price refresh interval (hours)",
    group: "Pricing",
    description: "How stale the models.dev snapshot may get. 0 disables the refresh entirely.",
    default: () => Number(process.env.PRICES_SYNC_INTERVAL_HOURS ?? 24),
    min: 0,
    max: 720,
  },
  "audit.maxPending": {
    key: "audit.maxPending",
    type: "number",
    label: "Audit queue depth",
    group: "Audit",
    description: "Audit entries held in memory before the oldest are dropped.",
    default: 1_000,
    min: 100,
    max: 100_000,
  },
};

/** A setting's value as stored or defaulted, plus where it came from. */
export interface ResolvedSetting {
  key: string;
  value: string | number | boolean;
  source: "database" | "default";
}

const DURATION_PATTERN = /^(\d+(?:\.\d+)?)(ms|s|m|h|d)?$/;
const DURATION_UNIT_MS: Record<string, number> = { ms: 1, s: 1_000, m: 60_000, h: 3_600_000, d: 86_400_000 };

/**
 * A duration as milliseconds.
 *
 * Also accepts a bare number, because JSON from a dashboard form arrives as a number and
 * "60000" and "60s" meaning different things depending on the caller would be a trap.
 */
export function durationToMs(value: string | number | boolean, fallback: number): number {
  if (typeof value === "number") return Number.isFinite(value) ? value : fallback;
  if (typeof value === "boolean") return fallback;
  const match = DURATION_PATTERN.exec(String(value).trim());
  if (!match) return fallback;
  const amount = Number(match[1]);
  const unit = match[2] ?? "ms";
  const ms = amount * (DURATION_UNIT_MS[unit] ?? 1);
  return Number.isFinite(ms) ? ms : fallback;
}

/** The duration units, longest first, so a millisecond count can be shown in the largest one that fits. */
const DURATION_UNITS: ReadonlyArray<readonly [string, number]> = [
  ["d", 86_400_000],
  ["h", 3_600_000],
  ["m", 60_000],
  ["s", 1_000],
  ["ms", 1],
];

/**
 * A millisecond count in the largest unit that divides it exactly.
 *
 * Bounds are stored in milliseconds, so without this a rejected value comes back as
 * "Must be at most 2592000000" - a number the reader has to divide by 86.4 million before it
 * means anything. As "30d" it says what it means.
 */
export function formatDuration(ms: number): string {
  for (const [unit, factor] of DURATION_UNITS) {
    if (ms >= factor && ms % factor === 0) return `${ms / factor}${unit}`;
  }
  return `${ms}ms`;
}

const defaultValueOf = (definition: SettingDefinition): string | number | boolean =>
  typeof definition.default === "function" ? definition.default() : definition.default;

/**
 * Whether a candidate is an acceptable value for a setting.
 *
 * Bounds are enforced rather than clamped: silently turning a mistyped `100000` minutes into
 * the maximum would leave the operator believing they had set what they typed.
 */
export function validateSetting(definition: SettingDefinition, raw: unknown): { ok: true; value: string | number | boolean } | { ok: false; message: string } {
  if (definition.type === "boolean") {
    if (typeof raw !== "boolean") return { ok: false, message: "Expected true or false." };
    return { ok: true, value: raw };
  }
  if (definition.type === "string") {
    if (typeof raw !== "string") return { ok: false, message: "Expected text." };
    return { ok: true, value: raw };
  }

  // Both `duration` and `number` are numeric with bounds; they differ in how the value is
  // written and read back, not in what is valid.
  const numeric = definition.type === "duration" ? durationToMs(raw as string | number, NaN) : Number(raw);
  if (!Number.isFinite(numeric)) {
    return { ok: false, message: definition.type === "duration" ? "Expected a duration like 30s, 15m, 24h or 7d." : "Expected a number." };
  }
  // A duration is reported back in the unit a person writes it in, not in milliseconds.
  const bound = (value: number) => (definition.type === "duration" ? formatDuration(value) : String(value));
  if (definition.min !== undefined && numeric < definition.min) {
    return { ok: false, message: `Must be at least ${bound(definition.min)}.` };
  }
  if (definition.max !== undefined && numeric > definition.max) {
    return { ok: false, message: `Must be at most ${bound(definition.max)}.` };
  }
  return { ok: true, value: numeric };
}

/**
 * The in-memory snapshot.
 *
 * Starts as the defaults so a request that arrives before the first load - or while the
 * database is unreachable - still gets a working value rather than undefined.
 */
const snapshot = new Map<string, ResolvedSetting>();

function seedDefaults() {
  for (const definition of Object.values(SETTINGS)) {
    if (!snapshot.has(definition.key)) {
      snapshot.set(definition.key, { key: definition.key, value: defaultValueOf(definition), source: "default" });
    }
  }
}
seedDefaults();

/** Load every stored setting into the snapshot. Best-effort and safe to call repeatedly. */
export async function loadInstanceSettings(): Promise<void> {
  seedDefaults();
  try {
    const rows = await prisma.systemSetting.findMany();
    const stored = new Map(rows.map((row) => [row.key, row.value]));
    for (const definition of Object.values(SETTINGS)) {
      const raw = stored.get(definition.key);
      if (raw === undefined || raw === null) {
        snapshot.set(definition.key, { key: definition.key, value: defaultValueOf(definition), source: "default" });
        continue;
      }
      const checked = validateSetting(definition, raw as unknown);
      /*
       * A stored value that no longer validates - hand-edited, or written by an older
       * version with wider bounds - falls back to the default. Serving a malformed setting
       * would mean a bad row takes down requests, which is worse than quietly ignoring it.
       */
      snapshot.set(
        definition.key,
        checked.ok
          ? { key: definition.key, value: checked.value, source: "database" }
          : { key: definition.key, value: defaultValueOf(definition), source: "default" },
      );
    }
  } catch {
    // Leave the snapshot as it is; the previous load is better than nothing.
  }
}

/** A setting as a raw value (string, number or boolean). */
export function setting(key: string): string | number | boolean {
  const entry = snapshot.get(key);
  if (entry) return entry.value;
  const definition = SETTINGS[key];
  return definition ? defaultValueOf(definition) : "";
}

/** A setting that is a duration, in milliseconds. */
export function settingMs(key: string, fallback = 0): number {
  const definition = SETTINGS[key];
  return durationToMs(setting(key), definition ? durationToMs(defaultValueOf(definition), fallback) : fallback);
}

/** A setting that is a plain number. */
export function settingNumber(key: string, fallback = 0): number {
  const value = Number(setting(key));
  return Number.isFinite(value) ? value : fallback;
}

/** Everything, resolved, for the API and the UI. */
export function listSettings(): (ResolvedSetting & { definition: SettingDefinition })[] {
  return Object.values(SETTINGS).map((definition) => ({
    ...(snapshot.get(definition.key) ?? { key: definition.key, value: defaultValueOf(definition), source: "default" as const }),
    definition,
  }));
}

/**
 * Write settings, then refresh the snapshot.
 *
 * All-or-nothing: one bad value rejects the whole patch rather than applying the good half,
 * because a partially applied settings form is harder to reason about than a rejected one.
 */
export async function updateSettings(patch: Record<string, unknown>): Promise<{ ok: true } | { ok: false; errors: Record<string, string> }> {
  const errors: Record<string, string> = {};
  const writes: { key: string; value: string | number | boolean }[] = [];

  for (const [key, raw] of Object.entries(patch)) {
    const definition = SETTINGS[key];
    if (!definition) {
      errors[key] = "Unknown setting.";
      continue;
    }
    const checked = validateSetting(definition, raw);
    if (!checked.ok) errors[key] = checked.message;
    else writes.push({ key, value: checked.value });
  }
  if (Object.keys(errors).length > 0) return { ok: false, errors };

  for (const write of writes) {
    await prisma.systemSetting.upsert({
      where: { key: write.key },
      create: { key: write.key, value: write.value as never },
      update: { value: write.value as never },
    });
  }
  await loadInstanceSettings();
  return { ok: true };
}

/** Return a setting to its declared default by removing the row. */
export async function resetSetting(key: string): Promise<boolean> {
  if (!SETTINGS[key]) return false;
  await prisma.systemSetting.deleteMany({ where: { key } });
  await loadInstanceSettings();
  return true;
}

/**
 * Keep the snapshot fresh.
 *
 * The write paths refresh it immediately, so this only covers rows changed by another
 * replica or by hand - which is exactly why it exists: `updateSettings` in one container
 * cannot know about a write in another.
 */
export function startSettingsRefresh(minutes = 5): () => void {
  const timer = setInterval(() => void loadInstanceSettings(), minutes * 60_000);
  timer.unref?.();
  return () => clearInterval(timer);
}
