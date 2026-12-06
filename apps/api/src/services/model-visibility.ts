/**
 * Which surfaces a model is switched off on.
 *
 * One switch used to govern everything: the catalogue row, `/v1/models`, the chat picker and the
 * provider card's own switch. That was right while the only reason to disable a model was "I do
 * not want to pay for it", and wrong the moment it is not - a model can be fine for agents
 * hitting `/v1` and wrong for the chat sidebar (too expensive per conversational turn, or simply
 * not what that audience should be picking).
 *
 * So a disable marker now carries a SCOPE:
 *
 *   "all"   off everywhere - what the catalogue's single switch writes, and what every row
 *           written before the split became, which is why existing data keeps behaving exactly
 *           as it did
 *   "api"   off for `/v1/*` and the other protocol listings only
 *   "chat"  off for the chat picker only
 *
 * A model is hidden from a surface when a marker exists for that surface OR for "all", so the
 * global row always wins and the per-surface rows only ever narrow.
 *
 * **There is never more than one row per model.** `setVisibility` reads the current pair of
 * booleans, applies the change and rewrites the marker as the normalised form - one "all" row
 * when both surfaces are off, one scoped row when only one is. Two rows that disagree ("api" off,
 * "chat" off) would be a second representation of the same fact, and the two would eventually
 * drift.
 */
import { prisma } from "./prisma.js";

export type Surface = "api" | "chat";
export type Scope = Surface | "all";

/** What `buildModelCatalog` should filter against. `any` keeps everything. */
export type VisibilityFilter = Surface | "any";

/** The marker a surface is hidden by: its own, or the global one. */
function scopesThatHide(surface: Surface): Scope[] {
  return [surface, "all"];
}

/**
 * The `provider:model` keys hidden from one surface.
 *
 * One query, no joins: the table is proportional to what is switched off, not to the catalogue.
 */
export async function hiddenKeys(surface: VisibilityFilter): Promise<Set<string>> {
  if (surface === "any") return new Set();
  const rows = await prisma.disabledModel.findMany({
    where: { scope: { in: scopesThatHide(surface) } },
    select: { provider: true, model: true },
  });
  return new Set(rows.map((row) => `${row.provider}:${row.model}`));
}

/** Per-model visibility for the catalogue, whose switch is global and whose rows show both. */
export async function visibilityByKey(): Promise<Map<string, { api: boolean; chat: boolean }>> {
  const rows = await prisma.disabledModel.findMany({
    select: { provider: true, model: true, scope: true },
  });

  const byKey = new Map<string, { api: boolean; chat: boolean }>();
  for (const row of rows) {
    const key = `${row.provider}:${row.model}`;
    const entry = byKey.get(key) ?? { api: true, chat: true };
    if (row.scope === "all") byKey.set(key, { api: false, chat: false });
    else if (row.scope === "api") byKey.set(key, { ...entry, api: false });
    else byKey.set(key, { ...entry, chat: false });
  }
  return byKey;
}

/** Rewrite one model's markers so they say exactly what the two booleans say. */
async function writeVisibility(provider: string, model: string, apiOn: boolean, chatOn: boolean) {
  const scope: Scope | null = apiOn && chatOn ? null : !apiOn && !chatOn ? "all" : apiOn ? "chat" : "api";

  await prisma.disabledModel.deleteMany({ where: { provider, model } });
  if (scope) {
    // `create`, not upsert: the delete above guarantees there is nothing to collide with, and a
    // compound unique on (provider, model, scope) would otherwise need the scope in the where.
    await prisma.disabledModel.create({ data: { provider, model, scope } });
  }
}

/**
 * Switch one model on or off, on one surface or globally.
 *
 * `surface: "all"` is what the catalogue writes: it sets both. `"api"` / `"chat"` narrow to one,
 * and take the OTHER surface's current state with them - flipping a per-surface switch must not
 * silently re-enable the other one, which is exactly what writing a single row would do.
 */
export async function setVisibility(
  provider: string,
  model: string,
  surface: Scope,
  enabled: boolean,
): Promise<{ api: boolean; chat: boolean }> {
  const rows = await prisma.disabledModel.findMany({
    where: { provider, model },
    select: { scope: true },
  });
  const scopes = new Set(rows.map((row) => row.scope));

  const current = {
    api: !scopes.has("all") && !scopes.has("api"),
    chat: !scopes.has("all") && !scopes.has("chat"),
  };

  const next =
    surface === "all"
      ? { api: enabled, chat: enabled }
      : { ...current, [surface]: enabled };

  await writeVisibility(provider, model, next.api, next.chat);
  return next;
}

/**
 * The same operation over a filtered list, for "enable everything I am looking at".
 *
 * Sequential on purpose: the normalisation is read-then-write, and SQLite-sized batches are not
 * the case here - the caller caps the list.
 */
export async function setVisibilityMany(
  items: { provider: string; model: string }[],
  surface: Scope,
  enabled: boolean,
): Promise<number> {
  for (const item of items) await setVisibility(item.provider, item.model, surface, enabled);
  return items.length;
}
