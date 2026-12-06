/**
 * Which models an account can ACTUALLY serve.
 *
 * A provider's `/models` is a catalogue, not an entitlement list. Copilot lists 56 models of which
 * only the `gpt-4o` family served; OpenCode Zen lists free models whose free tier runs out; Codex
 * lists slugs the plan does not include; and every provider retires ids that stay in the catalogue for
 * months. The synced `Account.models` therefore over-advertises, and the gateway kept offering models
 * that answer 404 - which surfaces to a person as "the model is broken".
 *
 * The only truthful check is to ask: one token of output per model, and the reply separates four
 * different facts that used to look identical in a request log:
 *
 *  - **ok** - the account served this model.
 *  - **model** - the account is fine, this model is not (404, "deprecated", "not supported"). Recorded,
 *    and routed around.
 *  - **throttled** - 429. Inconclusive for the MODEL, so the run stops rather than recording every
 *    remaining model as unavailable because a free tier ran out.
 *  - **account** - 401/402/403. The credential is the problem, not the model; the run stops and says so.
 *
 * Deliberately on demand, never scheduled: each probe is a real upstream call, and a background sweep
 * over 344 catalogue models would spend real money to learn something that changes on the order of
 * weeks.
 */
import { prisma } from "./prisma.js";
import { providerService } from "./provider.js";

/** What one probe means. Pure, so the classification is testable without a network. */
export type ProbeVerdict = "ok" | "model" | "throttled" | "account" | "transient";

/**
 * Read a failed probe.
 *
 * The status is the first signal and the message is the tie-breaker, because providers disagree:
 * OpenCode answers 404 for a retired model, Groq answers 400 with "model_not_found", and Mistral
 * answers 400 "Invalid model". A 400 is therefore NOT automatically "bad request" - it depends on what
 * it says, which is why the message is matched rather than the code alone.
 */
export function classifyProbe(status: number | null, message: string): ProbeVerdict {
  const text = message.toLowerCase();
  /*
   * A 403 is ambiguous and the message decides. OpenCode answers 403 "Model access is disabled. Change
   * model access at …/console" for a workspace that has not enabled a model - that is an ENTITLEMENT
   * refusal for THIS model, and treating it as a bad credential stopped the whole check on the first
   * model, leaving the rest unlearned. A 403 that names nothing is still the account.
   */
  if (status === 403 && /model (access|not)|not (enabled|allowed) for this model|model.*(disabled|forbidden)/.test(text)) {
    return "model";
  }
  if (status === 401 || status === 402 || status === 403) return "account";
  if (status === 429) return "throttled";
  /*
   * 404 and 410 are both about the MODEL: OpenCode answers 410 "Model beam-free has been deprecated."
   * for a retired id, and treating that as transient stopped the whole check on its first model - the
   * run reported "6 proved, 146 remaining" and recorded nothing.
   */
  if (status === 404 || status === 410) return "model";
  if (status === 400 || status === 422) {
    if (/model|deploy|not supported|unsupported|deprecat|does not exist|no such/.test(text)) return "model";
    // A 400 that says nothing about models is this request's problem, not the model's.
    return "transient";
  }
  return "transient";
}

export interface ModelCheckResult {
  /** Models this run proved the account serves. */
  available: string[];
  /** Models the account refused as unknown, retired or unsupported. */
  unavailable: string[];
  /** Models that could not be judged this run (rate limited, upstream hiccup). Not recorded either way. */
  skipped: string[];
  /** Why the run stopped early, when it did. */
  stoppedBecause: "complete" | "account" | "no-credential";
  /** Models still unchecked in the account's list. */
  remaining: number;
}

/** How many probes one call may make: each is a real upstream request. */
const MAX_PER_RUN = 24;

interface StoredChecks {
  checkedAt?: string;
  /** Models this account served. Recorded so the NEXT run continues instead of starting over. */
  available?: string[];
  unavailable?: string[];
}

/** The models this account is known to serve, from the stored check. */
export function availableModels(stored: unknown): Set<string> {
  const checks = (stored ?? {}) as StoredChecks;
  return new Set(Array.isArray(checks.available) ? checks.available.filter((m) => typeof m === "string") : []);
}

/** The models an account is known NOT to serve, from the stored check. */
export function unavailableModels(stored: unknown): Set<string> {
  const checks = (stored ?? {}) as StoredChecks;
  return new Set(Array.isArray(checks.unavailable) ? checks.unavailable.filter((m) => typeof m === "string") : []);
}

/**
 * Probe an account's own model list and record what it refuses.
 *
 * `limit` models per call, capped, and it never re-probes a model already known unavailable - the
 * point of recording is to stop paying for the same answer twice.
 */
export async function checkAccountModels(accountId: string, limit?: number): Promise<ModelCheckResult> {
  const account = await prisma.account.findFirst({ where: { id: accountId } });
  if (!account) throw new Error("Account not found");
  if (!account.apiKey && !account.accessToken) {
    return { available: [], unavailable: [], skipped: [], stoppedBecause: "no-credential", remaining: 0 };
  }

  const listed = Array.isArray(account.models) ? (account.models as string[]) : [];
  const known = unavailableModels(account.modelChecks);
  const served = availableModels(account.modelChecks);

  /*
   * Unchecked models first, so pressing the button again makes PROGRESS: re-probing the same six every
   * time would report "4 left" forever, which reads as a broken button. Once everything has been
   * checked, a run starts over - that is also how a plan upgrade or a model coming back gets noticed.
   */
  const unchecked = listed.filter((model) => !known.has(model) && !served.has(model));
  const candidates = unchecked.length > 0 ? unchecked : listed;
  const budget = Math.min(Math.max(1, limit ?? MAX_PER_RUN), MAX_PER_RUN);
  const batch = candidates.slice(0, budget);

  const available: string[] = [...served];
  const unavailable = [...known];
  const skipped: string[] = [];
  let stoppedBecause: ModelCheckResult["stoppedBecause"] = "complete";

  for (const model of batch) {
    try {
      await providerService.testAccount(account, model);
      available.push(model);
      // A model that answers is no longer on the unavailable list, even if it was before: plans get
      // upgraded and retired ids come back.
      const at = unavailable.indexOf(model);
      if (at !== -1) unavailable.splice(at, 1);
      if (!available.includes(model)) available.push(model);
    } catch (err: any) {
      const status = Number(err?.status ?? err?.statusCode ?? err?.response?.status ?? 0) || null;
      const message = String(err?.message ?? err ?? "");
      const verdict = classifyProbe(status, message);

      if (verdict === "model") {
        unavailable.push(model);
        continue;
      }
      /*
       * A refused CREDENTIAL ends the run - every remaining model would answer the same way, and the
       * operator needs to know the account is the problem, not the catalogue.
       *
       * A rate limit or an upstream hiccup skips THIS model and continues. Stopping there was worse
       * than useless on a real account: the free tier was exhausted on model #2, so the run reported
       * nothing about the 140 models behind it. Neither verdict is recorded, so nothing is claimed
       * that was not proven.
       */
      if (verdict === "account") {
        stoppedBecause = "account";
        break;
      }
      skipped.push(model);
    }
  }

  await prisma.account.update({
    where: { id: account.id },
    data: {
      modelChecks: {
        checkedAt: new Date().toISOString(),
        available: [...new Set(available)],
        unavailable: [...new Set(unavailable)],
      } as never,
    },
  });

  return {
    // Only what THIS run proved, not every model that happens to be absent from the refusal list.
    available: batch.filter((model) => !unavailable.includes(model)),
    unavailable: [...new Set(unavailable)],
    skipped,
    stoppedBecause,
    remaining: listed.filter((model) => !available.includes(model) && !unavailable.includes(model)).length,
  };
}
