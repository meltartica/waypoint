import { prisma } from "./prisma.js";
import { PROVIDER_SPECS } from "@waypoint/adapters";

/**
 * Per-account provider quota ("how much is left on this subscription").
 *
 * Waypoint already knows what it *served* (the `requests` table), but not what a
 * subscription has *left* — that lives upstream, behind each provider's own
 * usage surface. This module reads those surfaces and normalizes them into one
 * shape the Quota page can render without provider-specific branches.
 *
 * Nothing here ever throws: a provider that has no public usage API, an expired
 * token or a changed response shape must surface as `status: "unavailable"` with
 * a reason, never as a 500 or an empty page.
 *
 * Provider notes (researched against the OmniRoute reference implementation,
 * github.com/diegosouzapw/OmniRoute, `open-sse/services/usage/`):
 *   - github_copilot: `api.github.com/copilot_internal/user` with the GitHub
 *     OAuth token. Paid plans answer with `quota_snapshots`; free/limited plans
 *     answer with `monthly_quotas` + `limited_user_quotas`, where the latter
 *     holds the **remaining** count, not the used one — inverting it shows
 *     "0% used / 100% used" backwards.
 *   - codex: `chatgpt.com/backend-api/wham/usage` with the ChatGPT access
 *     token plus the Codex client identity headers. Returns a primary (5h) and
 *     secondary (7d) window as `used_percent` (0-100).
 *   - opencode_go: `GET opencode.ai/console/api/go/status`, a real JSON API (no
 *     markup scraping). Needs the `auth` cookie, the `__Host-console_session`
 *     cookie **and** the `x-org-id` header — the auth cookie alone 401s.
 *   - **opencode_zen is not here at all.** Zen is pay-as-you-go credit, not a
 *     metered subscription, so there is nothing upstream to read; it lives in
 *     `NO_QUOTA_PROVIDERS` and is answered by the usage aggregate instead.
 *   - Everything else (OpenAI, Anthropic, Google, Groq, DeepSeek, Mistral,
 *     Xiaomi) bills against a balance and publishes nothing to read.
 */

export type QuotaStatus = "ok" | "unavailable";

export interface QuotaWindow {
  key: string;
  label: string;
  /** 0-100. What the provider reports; `remainingPercent` is derived from it. */
  usedPercent: number;
  remainingPercent: number;
  resetAt: string | null;
  /** Set when the window is denominated in something richer than a percentage. */
  used?: number;
  total?: number;
  unit?: "USD" | "requests" | "percent";
}

export interface AccountQuota {
  accountId: string;
  provider: string;
  nickname: string | null;
  status: QuotaStatus;
  /** Why there are no numbers, when there are none. */
  reason?: string;
  plan?: string;
  windows: QuotaWindow[];
  /** Raw upstream payload, for the "what did the provider actually say" drawer. */
  raw?: unknown;
  fetchedAt: string;
}

const TIMEOUT_MS = 8_000;

/**
 * Providers with **no remaining-allowance API**, so the page shows what Waypoint
 * itself served instead of a subscription meter.
 *
 * Two distinct reasons, both ending in the same place:
 *   - per-token API providers (OpenAI, Anthropic, Google, Groq, DeepSeek,
 *     Mistral, Xiaomi) bill against a balance and publish no "how much is left";
 *   - **`opencode_zen` is pay-as-you-go credits, not a metered subscription.**
 *     Only `opencode_go` has a console meter (`/console/api/go/status`); Zen has
 *     nothing to read, so it belongs here rather than producing a permanent
 *     "unavailable" card.
 */
export const NO_QUOTA_PROVIDERS = new Set<string>([  // Derived from the specs, so a provider with no meter is exempt by default
  // instead of being forgotten and rendering a permanent "unavailable" card.
  // `opencode_zen` is here because it is pay-as-you-go credit, not a metered
  // subscription; `quota: "opencode_go"` is the one OpenCode endpoint with a
  // published allowance.
  ...PROVIDER_SPECS.filter((spec) => spec.quota === null).map((spec) => spec.id as string),
]);

function clampPercent(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(100, value));
}

function toNumber(value: unknown, fallback = Number.NaN): number {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string") {
    const parsed = Number.parseFloat(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return fallback;
}

function toRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

/** Reads the first present key, so camelCase and snake_case both work. */
function field(source: Record<string, unknown>, ...names: string[]): unknown {
  for (const name of names) {
    if (source[name] !== undefined && source[name] !== null) return source[name];
  }
  return undefined;
}

function isoFromEpoch(value: unknown): string | null {
  const seconds = toNumber(value, 0);
  if (seconds <= 0) return null;
  // Unix seconds (< 1e12) or milliseconds (>= 1e12) — providers use both.
  const ms = seconds < 1e12 ? seconds * 1000 : seconds;
  const date = new Date(ms);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

function isoFromDateString(value: unknown): string | null {
  if (typeof value !== "string" || !value.trim()) return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
}

/** `reset_at` / `resetAt` epoch, `reset_after_seconds`, or an ISO date string. */
function parseResetAt(source: Record<string, unknown>, dateValue?: unknown): string | null {
  // ISO strings first: the OpenCode console reports `resetsAt` as an ISO date,
  // and a plain Date.parse round-trip keeps it exact.
  const iso = isoFromDateString(field(source, "resetsAt", "resets_at"));
  if (iso) return iso;

  const epoch = field(source, "reset_at", "resetAt");
  const fromEpoch = isoFromEpoch(epoch);
  if (fromEpoch) return fromEpoch;

  const afterSeconds = toNumber(field(source, "reset_after_seconds", "resetAfterSeconds"), 0);
  if (afterSeconds > 0) return new Date(Date.now() + afterSeconds * 1000).toISOString();

  return isoFromDateString(dateValue);
}

function window(
  key: string,
  label: string,
  usedPercent: number,
  resetAt: string | null,
  extra: Partial<QuotaWindow> = {},
): QuotaWindow {
  const clamped = clampPercent(usedPercent);
  return {
    key,
    label,
    usedPercent: clamped,
    remainingPercent: clampPercent(100 - clamped),
    resetAt,
    ...extra,
  };
}

async function fetchWithTimeout(url: string, init: RequestInit): Promise<Response> {
  return fetch(url, { ...init, signal: AbortSignal.timeout(TIMEOUT_MS) });
}

// ─── GitHub Copilot ───────────────────────────────────────────────────────────

/**
 * `copilot_internal` is Copilot's own internal API — it requires the GitHub
 * OAuth/access token (not the short-lived copilot token) and the editor identity
 * headers the Copilot clients send.
 */
async function fetchCopilotQuota(
  accessToken: string,
): Promise<{ windows: QuotaWindow[]; plan?: string; raw: unknown }> {
  const res = await fetchWithTimeout("https://api.github.com/copilot_internal/user", {
    headers: {
      Authorization: `token ${accessToken}`,
      Accept: "application/json",
      "X-GitHub-Api-Version": "2026-08-01",
      "User-Agent": "GitHubCopilotChat/0.26.7",
      "Editor-Version": "vscode/1.99.3",
      "Editor-Plugin-Version": "copilot-chat/0.26.7",
    },
  });

  if (res.status === 401 || res.status === 403) {
    throw new Error("GitHub token expired or lacks Copilot access. Re-authorize the account.");
  }
  if (!res.ok) throw new Error(`GitHub returned ${res.status} ${res.statusText}`);

  const data = toRecord(await res.json());
  const windows: QuotaWindow[] = [];

  // Paid plans: explicit snapshots with total/remaining/percent.
  const snapshots = toRecord(field(data, "quota_snapshots", "quotaSnapshots"));
  if (Object.keys(snapshots).length > 0) {
    const resetDate = field(data, "quota_reset_date", "quotaResetDate");
    for (const [key, label] of [
      ["premium_interactions", "Premium requests"],
      ["chat", "Chat"],
      ["completions", "Completions"],
    ] as const) {
      const snap = toRecord(snapshots[key]);
      if (Object.keys(snap).length === 0) continue;

      const unlimited = snap.unlimited === true;
      const total = toNumber(field(snap, "total", "entitlement"), 0);
      const remaining = toNumber(snap.remaining, Number.NaN);
      const used = toNumber(snap.used, Number.NaN);
      const percentRemaining = toNumber(
        field(snap, "percent_remaining", "percentRemaining"),
        Number.NaN,
      );

      // Derive whichever of the three the payload omits.
      let usedPercent: number;
      if (Number.isFinite(percentRemaining)) {
        usedPercent = 100 - percentRemaining;
      } else if (total > 0 && Number.isFinite(remaining)) {
        usedPercent = ((total - remaining) / total) * 100;
      } else if (total > 0 && Number.isFinite(used)) {
        usedPercent = (used / total) * 100;
      } else if (unlimited) {
        usedPercent = 0;
      } else {
        continue;
      }

      windows.push(
        window(key, label, usedPercent, isoFromDateString(resetDate), {
          used: Number.isFinite(used) ? used : undefined,
          total: total > 0 ? total : undefined,
          unit: "requests",
        }),
      );
    }
  } else {
    // Free / limited plans: `monthly_quotas` is the allowance and
    // `limited_user_quotas` is the *remaining* count (it counts down to 0).
    const monthly = toRecord(field(data, "monthly_quotas", "monthlyQuotas"));
    const remainingQuotas = toRecord(field(data, "limited_user_quotas", "limitedUserQuotas"));
    const resetDate = field(data, "limited_user_reset_date", "limitedUserResetDate");

    for (const [key, label] of [
      ["premium_interactions", "Premium requests"],
      ["chat", "Chat"],
      ["completions", "Completions"],
    ] as const) {
      const total = toNumber(monthly[key], 0);
      if (total <= 0) continue;
      const remaining = Math.min(Math.max(0, toNumber(remainingQuotas[key], 0)), total);
      windows.push(
        window(key, label, ((total - remaining) / total) * 100, isoFromDateString(resetDate), {
          used: total - remaining,
          total,
          unit: "requests",
        }),
      );
    }
  }

  if (windows.length === 0) {
    throw new Error("Copilot returned no quota windows for this plan.");
  }

  return { windows, plan: inferCopilotPlan(data), raw: data };
}

/**
 * The payload reports a plan/SKU but no display name, so the tier is inferred —
 * first from the strings it does send, then from the premium allowance, which is
 * the one number that differs by plan.
 */
function inferCopilotPlan(data: Record<string, unknown>): string | undefined {
  const plan = String(field(data, "copilot_plan", "copilotPlan") ?? "");
  const sku = String(field(data, "access_type_sku", "accessTypeSku") ?? "");
  const combined = `${sku} ${plan}`.toUpperCase();

  if (/PRO\+|PRO_PLUS|PROPLUS/.test(combined)) return "Copilot Pro+";
  if (combined.includes("ENTERPRISE")) return "Copilot Enterprise";
  if (combined.includes("BUSINESS")) return "Copilot Business";
  if (combined.includes("STUDENT")) return "Copilot Student";
  if (combined.includes("FREE")) return "Copilot Free";
  if (combined.includes("PRO")) return "Copilot Pro";

  const monthly = toRecord(field(data, "monthly_quotas", "monthlyQuotas"));
  const premium = toNumber(monthly.premium_interactions, 0);
  if (premium >= 1400) return "Copilot Pro+";
  if (premium >= 900) return "Copilot Enterprise";
  if (premium >= 250) return "Copilot Business";
  if (premium > 0) return "Copilot Free";

  return combined.trim() ? `Copilot ${combined.trim()}` : "GitHub Copilot";
}

// ─── Codex ────────────────────────────────────────────────────────────────────

/**
 * Codex usage lives behind the ChatGPT backend, which only answers the Codex
 * client identity (`originator` + `User-Agent`), so those headers are sent
 * verbatim. Windows arrive as `used_percent` (0-100) for a primary (5h) and a
 * secondary (7d) rate limit, with an optional additional "Spark" limit.
 */
async function fetchCodexQuota(
  accessToken: string,
): Promise<{ windows: QuotaWindow[]; plan?: string; raw: unknown }> {
  const res = await fetchWithTimeout("https://chatgpt.com/backend-api/wham/usage", {
    headers: {
      Authorization: `Bearer ${accessToken}`,
      Accept: "application/json",
      "Content-Type": "application/json",
      originator: "codex_cli_rs",
      "User-Agent": "codex-cli/0.48.0 (Windows 10.0.26200; x64)",
      Version: "0.48.0",
    },
  });

  if (res.status === 401 || res.status === 403) {
    throw new Error("ChatGPT token expired or lacks Codex access. Re-authorize the account.");
  }
  if (!res.ok) throw new Error(`Codex usage endpoint returned ${res.status} ${res.statusText}`);

  const data = toRecord(await res.json());
  const windows: QuotaWindow[] = [];

  const readRateLimit = (
    rateLimit: Record<string, unknown>,
    suffix: string,
    suffixLabel: string,
  ) => {
    const primary = toRecord(field(rateLimit, "primary_window", "primaryWindow"));
    const secondary = toRecord(field(rateLimit, "secondary_window", "secondaryWindow"));

    if (Object.keys(primary).length > 0) {
      windows.push(
        window(
          `session${suffix}`,
          `Session · 5h${suffixLabel}`,
          toNumber(field(primary, "used_percent", "usedPercent"), 0),
          parseResetAt(primary),
        ),
      );
    }
    if (Object.keys(secondary).length > 0) {
      windows.push(
        window(
          `weekly${suffix}`,
          `Weekly · 7d${suffixLabel}`,
          toNumber(field(secondary, "used_percent", "usedPercent"), 0),
          parseResetAt(secondary),
        ),
      );
    }
  };

  readRateLimit(toRecord(field(data, "rate_limit", "rateLimit")), "", "");

  // Additional product limits (e.g. the Spark model) ride alongside the main one.
  const additional = field(data, "additional_rate_limits", "additionalRateLimits");
  if (Array.isArray(additional)) {
    for (const entryValue of additional) {
      const entry = toRecord(entryValue);
      const name =
        String(field(entry, "limit_name", "limitName", "metered_feature", "meteredFeature") ?? "") ||
        "Additional";
      readRateLimit(toRecord(field(entry, "rate_limit", "rateLimit")), `_${name}`, ` · ${name}`);
    }
  }

  if (windows.length === 0) {
    throw new Error("Codex returned no rate-limit windows for this plan.");
  }

  const planType = field(data, "plan_type", "planType");
  const banked = toRecord(
    field(data, "rate_limit_reset_credits", "rateLimitResetCredits"),
  );
  const bankedCount = toNumber(field(banked, "available_count", "availableCount"), Number.NaN);

  return {
    windows,
    plan: typeof planType === "string" ? `ChatGPT ${planType}` : "ChatGPT Codex",
    raw: Number.isFinite(bankedCount) ? { ...data, bankedResetCredits: bankedCount } : data,
  };
}

// ─── OpenCode (Go / Zen) ──────────────────────────────────────────────────────

/**
 * OpenCode's console exposes a **real JSON quota API** — no HTML scraping:
 *
 *   GET https://opencode.ai/console/api/go/status
 *   Cookie: auth=<sealed cookie>; __Host-console_session=<session>
 *   x-org-id: wrk_…            ← the console organisation id, REQUIRED
 *   Referer: https://opencode.ai/console/<org>/go
 *
 * It answers with the subscription's billed meters. The fields are named
 * `…MicroCents`, but the values are NOT micro-cents — see `METER_UNITS_PER_USD`:
 *
 *   { "access": { "startsAt", "endsAt", "cancelAtPeriodEnd",
 *                 "meters": { "fiveHour": { limitMicroCents, usedMicroCents, resetsAt },
 *                             "week":     { … }, "month": { … } } } }
 *
 * Three things are easy to get wrong, each verified by bisecting live requests:
 *   - **`x-org-id` is mandatory.** Without it the endpoint answers 401 even with
 *     a perfectly valid cookie.
 *   - **`__Host-console_session` is mandatory too.** The `auth` cookie alone is
 *     not enough; sending only `auth` also 401s. (This is why a single-cookie
 *     setup reads as "expired credentials" when nothing has actually expired.)
 *   - **The org id is NOT recoverable from the cookie.** It is a sealed Iron
 *     token — `Fe26.2**…` with an encrypted payload — so `split(".")[1]` finds
 *     nothing. It has to be stored on the account.
 */
const OPENCODE_CONSOLE_BASE =
  process.env.OPENCODE_CONSOLE_URL ?? "https://opencode.ai/console/api";

/** Meter key → display label. These are the subscription's own names. */
const OPENCODE_METERS: { key: string; label: string }[] = [
  { key: "fiveHour", label: "5-hour rolling" },
  { key: "week", label: "Weekly" },
  { key: "month", label: "Monthly" },
];

/**
 * Divisor for the console's meter amounts.
 *
 * **The upstream field is named `limitMicroCents`, but it is NOT micro-cents —
 * the values are 10× larger than that name implies.** A live 5h meter reports
 * `limitMicroCents: 1200000000`, and the plan's actual 5-hour allowance is
 * **$12**, so `1e8` units = US$1. Reading the name literally and dividing by
 * `1e9` reported every amount at one tenth ($1.20 / $3.00 / $6.00 instead of
 * $12 / $30 / $60), while the percentages stayed right because they are ratios
 * of two amounts and the error cancels.
 *
 * The tell is the shape of the numbers: every live limit lands exactly on a
 * round dollar figure at `1e8` (12, 30, 60) and on a nonsensical decimal at
 * `1e9` (1.2, 3, 6). Prefer that roundness check over the field's name if this
 * ever needs re-deriving.
 */
const METER_UNITS_PER_USD = 1e8;

/**
 * Splits a pasted cookie header into the two cookies the console checks.
 *
 * Accepts the whole header (`auth=…; __Host-console_session=…`) or a bare
 * `auth` value, so it does not matter how much of the header the operator
 * copied. Only these two are forwarded — the rest of the jar (Stripe, locale)
 * is not ours to replay.
 */
function openCodeCookies(raw: string): string {
  const trimmed = raw.trim();
  const session = /__Host-console_session=([^;\s]+)/.exec(trimmed)?.[1];
  const auth = /(?:^|;\s*)auth=([^;]+)/.exec(trimmed)?.[1] ?? trimmed.replace(/^auth=/, "");
  const parts = [`auth=${auth}`];
  if (session) parts.push(`__Host-console_session=${session}`);
  return parts.join("; ");
}

/** True when the pasted value includes the console session cookie. */
function hasConsoleSession(raw: string): boolean {
  return /__Host-console_session=/.test(raw);
}

async function fetchOpenCodeQuota(account: {
  sessionCookie: string | null;
  orgId: string | null;
}): Promise<{ windows: QuotaWindow[]; plan?: string; raw: unknown }> {
  if (!account.sessionCookie) {
    throw new Error(
      "No OpenCode session cookie stored. Open the console in a browser, copy the whole Cookie " +
        "header from DevTools → Network → the /console/api/go/status request, and paste it in " +
        "Edit Account.",
    );
  }
  if (!account.orgId) {
    throw new Error(
      "No OpenCode workspace id stored. Copy the `x-org-id` header (`wrk_…`) from the same " +
        "request and paste it in Edit Account. The console API requires it and it cannot be " +
        "read out of the cookie.",
    );
  }

  const orgId = account.orgId.trim();
  const url = `${OPENCODE_CONSOLE_BASE.replace(/\/+$/, "")}/go/status`;

  const res = await fetchWithTimeout(url, {
    headers: {
      Cookie: openCodeCookies(account.sessionCookie),
      // Mandatory: 401 without it, even with a valid cookie.
      "x-org-id": orgId,
      Accept: "application/json, text/plain, */*",
      // Must look like a console navigation, or the request reads as cross-site.
      Referer: `https://opencode.ai/console/${encodeURIComponent(orgId)}/go`,
      Origin: "https://opencode.ai",
      "User-Agent":
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:156.0) Gecko/20100101 Firefox/156.0",
      "Sec-Fetch-Site": "same-origin",
      "Sec-Fetch-Mode": "cors",
      "Sec-Fetch-Dest": "empty",
    },
  });

  if (res.status === 401 || res.status === 403) {
    // Name the specific cause when we can tell: a jar missing the console
    // session cookie 401s exactly like an expired one, and the fix differs.
    throw new Error(
      hasConsoleSession(account.sessionCookie)
        ? "OpenCode rejected the stored credentials (401). The session has most likely expired. " +
            "Re-copy the whole Cookie header and the x-org-id from the console."
        : "OpenCode rejected the stored credentials (401). The `auth` cookie alone is not enough: " +
            "paste the **whole Cookie header**, which also carries `__Host-console_session`.",
    );
  }
  if (!res.ok) throw new Error(`OpenCode console returned ${res.status} ${res.statusText}`);

  const data = toRecord(await res.json());
  const access = toRecord(field(data, "access", "subscription"));
  const meters = toRecord(access.meters);

  if (Object.keys(meters).length === 0) {
    throw new Error(
      "The OpenCode response carried no subscription meters, so this account may have no active plan.",
    );
  }

  // The monthly meter carries no `resetsAt` upstream — verified against the live
  // response. The subscription period end is what the console displays for it,
  // so surface that rather than showing no reset at all. This must happen
  // BEFORE the windows are built, since `parseResetAt` reads the meter.
  const endsAt = field(access, "endsAt", "ends_at");
  const month = toRecord(meters.month);
  const monthReset = isoFromDateString(field(month, "resetsAt", "resets_at"));
  if (Object.keys(month).length > 0 && !monthReset) {
    const end = isoFromDateString(endsAt);
    if (end) meters.month = { ...month, resetsAt: end };
  }

  const windows: QuotaWindow[] = [];
  for (const { key, label } of OPENCODE_METERS) {
    const meter = toRecord(meters[key]);
    if (Object.keys(meter).length === 0) continue;

    const limitMicro = toNumber(field(meter, "limitMicroCents", "limit_micro_cents"), 0);
    const usedMicro = toNumber(field(meter, "usedMicroCents", "used_micro_cents"), 0);
    if (limitMicro <= 0) continue;

    const limit = limitMicro / METER_UNITS_PER_USD;
    const used = usedMicro / METER_UNITS_PER_USD;

    windows.push(
      window(key, label, (used / limit) * 100, parseResetAt(meter), {
        used: Number(used.toFixed(2)),
        total: Number(limit.toFixed(2)),
        unit: "USD",
      }),
    );
  }

  if (windows.length === 0) {
    throw new Error("The OpenCode subscription reported no meters with a non-zero limit.");
  }

  const cancelling = access.cancelAtPeriodEnd === true;
  const renewal = isoFromDateString(endsAt);
  const plan = renewal
    ? `${cancelling ? "Cancels" : "Renews"} ${new Date(renewal).toLocaleDateString()}`
    : "OpenCode Go";

  // Amounts are intentionally left in the payload as reported; the console also
  // returns subscriber and payment-method ids, which are dropped rather than
  // echoed back to the browser.
  return {
    windows,
    plan,
    raw: {
      access: {
        startsAt: access.startsAt ?? null,
        endsAt: endsAt ?? null,
        cancelAtPeriodEnd: cancelling,
        meters,
      },
    },
  };
}

// ─── Orchestration ────────────────────────────────────────────────────────────

/**
 * Quota for every account on the instance.
 *
 * Accounts are instance-wide, so `userId` is accepted only to keep the call
 * signature stable at the route layer; it does not filter. All accounts are
 * fetched concurrently; each one resolves to a result, never a rejection, so one
 * provider outage cannot blank the page.
 */
export async function getQuotas(_userId: string): Promise<AccountQuota[]> {
  const accounts = await prisma.account.findMany({
    where: {},
    orderBy: [{ provider: "asc" }, { priority: "asc" }],
    select: {
      id: true,
      provider: true,
      nickname: true,
      active: true,
      apiKey: true,
      accessToken: true,
      sessionCookie: true,
      orgId: true,
    },
  });

  return Promise.all(
    accounts.map(async (account): Promise<AccountQuota> => {
      const base = {
        accountId: account.id,
        provider: account.provider,
        nickname: account.nickname,
        fetchedAt: new Date().toISOString(),
      };

      if (NO_QUOTA_PROVIDERS.has(account.provider)) {
        return {
          ...base,
          status: "unavailable",
          reason:
            account.provider === "opencode_zen"
              ? "OpenCode Zen is pay-as-you-go credit, not a metered subscription, so there is nothing to read. See usage below."
              : "This provider bills against a balance and publishes no remaining-usage API. See usage below.",
          windows: [],
        };
      }

      try {
        let result: { windows: QuotaWindow[]; plan?: string; raw: unknown };

        switch (account.provider) {
          case "github_copilot":
            if (!account.accessToken) throw new Error("No GitHub token stored on this account.");
            result = await fetchCopilotQuota(account.accessToken);
            break;
          case "codex":
            if (!account.accessToken) throw new Error("No ChatGPT token stored on this account.");
            result = await fetchCodexQuota(account.accessToken);
            break;
          // `opencode_zen` is deliberately absent: only `opencode_go` has a
          // console meter, and Zen is listed in NO_QUOTA_PROVIDERS above.
          case "opencode_go":
            result = await fetchOpenCodeQuota(account);
            break;
          default:
            return {
              ...base,
              status: "unavailable",
              reason: "No quota source is known for this provider.",
              windows: [],
            };
        }

        return {
          ...base,
          status: "ok",
          plan: result.plan,
          windows: result.windows,
          raw: result.raw,
        };
      } catch (err) {
        return {
          ...base,
          status: "unavailable",
          reason: err instanceof Error ? err.message : "Unknown error fetching quota.",
          windows: [],
        };
      }
    }),
  );
}

/**
 * What Waypoint served, per provider — the fallback for a provider with no
 * remaining-allowance API.
 *
 * This is a different question from quota and is answered from a different
 * place: quota is what the *provider* says is left, while this is what the
 * gateway's own `requests` table recorded. It is the only truthful thing to show
 * for a per-token provider, and it is also what makes a metered subscription
 * legible alongside its meter.
 *
 * Deliberately **not** range-filtered: the page states these are lifetime
 * totals, and a total that silently depended on a range selector elsewhere in
 * the app would be misread.
 */
export interface ProviderUsage {
  provider: string;
  requests: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  /** Sum of recorded cost in USD. Requests with no catalog price contribute 0. */
  cost: number;
  /**
   * How many of `requests` could not be priced.
   *
   * Without this, a provider whose models are missing from the catalog shows a
   * $0.00 cost that looks like "free" rather than "unknown" — the same
   * distinction the dashboard's unpriced count exists to make.
   */
  unpricedRequests: number;
}

/**
 * `knownProviders` are the providers with a configured account.
 *
 * They are included even with zero traffic, so every provider the operator
 * configured is accounted for on the page. Building the table from the
 * `requests` table alone silently omitted a provider that has an account but has
 * not been used — which reads as "missing", not "unused".
 */
export async function getProviderUsage(knownProviders: string[] = []): Promise<ProviderUsage[]> {
  const [totals, unpriced] = await Promise.all([
    prisma.request.groupBy({
      by: ["provider"],
      _count: { _all: true },
      _sum: {
        inputTokens: true,
        outputTokens: true,
        cacheReadTokens: true,
        cacheWriteTokens: true,
        cost: true,
      },
    }),
    prisma.request.groupBy({
      by: ["provider"],
      where: { unpriced: true },
      _count: { _all: true },
    }),
  ]);

  const unpricedByProvider = new Map(unpriced.map((r) => [r.provider, r._count._all]));
  const byProvider = new Map<string, ProviderUsage>();

  for (const provider of knownProviders) {
    byProvider.set(provider, {
      provider,
      requests: 0,
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      cost: 0,
      unpricedRequests: 0,
    });
  }

  for (const row of totals) {
    byProvider.set(row.provider, {
      provider: row.provider,
      requests: row._count._all,
      inputTokens: row._sum.inputTokens ?? 0,
      outputTokens: row._sum.outputTokens ?? 0,
      cacheReadTokens: row._sum.cacheReadTokens ?? 0,
      cacheWriteTokens: row._sum.cacheWriteTokens ?? 0,
      cost: row._sum.cost ?? 0,
      unpricedRequests: unpricedByProvider.get(row.provider) ?? 0,
    });
  }

  // Most-used first: the page is about where the spend went. Untouched providers
  // fall to the bottom in alphabetical order rather than by insertion order.
  return [...byProvider.values()].sort(
    (a, b) => b.cost - a.cost || b.requests - a.requests || a.provider.localeCompare(b.provider),
  );
}


