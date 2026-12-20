/**
 * Query row types and aggregation helpers for the public data service:
 * cross-provider model summaries, company totals and stacked daily graph series.
 */
import { prisma } from "./prisma.js";
import { modelIdentity, modelKey, type ModelIdentity } from "./model-authors.js";

const TOP_GRAPH_MODELS = 7;
export const GRAPH_DAYS = 14;
const n = (value: unknown) => (Number.isFinite(Number(value)) ? Number(value) : 0);
export type DailyRow = { day: Date; model: string; tokens: number };
export type SessionRow = { model: string; sessions: number; sessioncost: number; sessiontokens: number };
export type ModelRow = {
  provider: string;
  model: string;
  requests: number;
  tokens: number;
  inputtokens: number;
  outputtokens: number;
  cachereadtokens: number;
  cachewritetokens: number;
  cost: number;
  avglatencyms: number | null;
  medianttftms: number | null;
  tokenspersecond: number | null;
};
export async function modelNameIndex(modelIds: string[]) {
  if (modelIds.length === 0) return new Map<string, string>();
  const rows = await prisma.modelPrice.findMany({
    where: { model: { in: [...new Set(modelIds)] } },
    select: { model: true, name: true },
  });
  const index = new Map<string, string>();
  for (const row of rows) if (!index.has(row.model) && row.name) index.set(row.model, row.name);
  return index;
}

export function buildModels(rows: ModelRow[], names: Map<string, string>, sessions: Map<string, SessionRow>) {
  const grouped = new Map<string, ReturnType<typeof emptyModel>>();
  for (const row of rows) {
    const identity = modelIdentity(row.model, names.get(row.model));
    const key = modelKey(row.model, names.get(row.model));
    const entry = grouped.get(key) ?? emptyModel(identity, key);
    const session = sessions.get(row.model);
    entry.requests += n(row.requests);
    entry.tokens += n(row.tokens);
    entry.inputTokens += n(row.inputtokens);
    entry.outputTokens += n(row.outputtokens);
    entry.cacheReadTokens += n(row.cachereadtokens);
    entry.cacheWriteTokens += n(row.cachewritetokens);
    entry.cost += n(row.cost);
    entry._latency += Math.max(0, n(row.avglatencyms)) * n(row.requests);
    entry._ttft += row.medianttftms == null ? 0 : n(row.medianttftms) * n(row.requests);
    entry._speed += Math.max(0, n(row.tokenspersecond)) * n(row.requests);
    entry._sessions += session ? n(session.sessions) : 0;
    entry._sessionCost += session ? n(session.sessioncost) * n(session.sessions) : 0;
    entry._sessionTokens += session ? n(session.sessiontokens) * n(session.sessions) : 0;
    entry.providers.add(row.provider);
    grouped.set(key, entry);
  }
  return [...grouped.entries()].map(([key, entry]) => {
    const requests = entry.requests || 1;
    const pricedInput = entry.inputTokens + entry.cacheReadTokens;
    return {
      key,
      name: entry.name,
      slug: entry.slug,
      company: entry.company,
      companySlug: entry.companySlug,
      providers: [...entry.providers].sort(),
      requests: entry.requests,
      tokens: entry.tokens,
      inputTokens: entry.inputTokens,
      outputTokens: entry.outputTokens,
      cacheReadTokens: entry.cacheReadTokens,
      cacheWriteTokens: entry.cacheWriteTokens,
      cost: entry.cost,
      share: 0,
      costPer1MTokens: entry.tokens > 0 ? (entry.cost / entry.tokens) * 1_000_000 : 0,
      cacheRatio: pricedInput > 0 ? entry.cacheReadTokens / pricedInput : 0,
      sessionCost: entry._sessions > 0 ? entry._sessionCost / entry._sessions : 0,
      sessionTokens: entry._sessions > 0 ? entry._sessionTokens / entry._sessions : 0,
      tokensPerSecond: entry._speed / requests,
      avgLatencyMs: entry._latency / requests,
      medianTtftMs: entry._ttft > 0 ? entry._ttft / requests : null,
    };
  });
}
function emptyModel(identity: ModelIdentity, key: string) {
  return {
    key,
    ...identity,
    requests: 0,
    tokens: 0,
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    cost: 0,
    _latency: 0,
    _ttft: 0,
    _speed: 0,
    _sessions: 0,
    _sessionCost: 0,
    _sessionTokens: 0,
    providers: new Set<string>(),
  };
}

export function companyRows(models: ReturnType<typeof buildModels>, totalTokens: number) {
  const map = new Map<string, {
    name: string; slug: string; requests: number; tokens: number; cost: number; models: number;
  }>();
  for (const model of models) {
    const row = map.get(model.companySlug) ?? {
      name: model.company, slug: model.companySlug, requests: 0, tokens: 0, cost: 0, models: 0,
    };
    row.requests += model.requests;
    row.tokens += model.tokens;
    row.cost += model.cost;
    row.models += 1;
    map.set(model.companySlug, row);
  }
  const totalRequests = models.reduce((sum, m) => sum + m.requests, 0) || 1;
  const totalCost = models.reduce((sum, m) => sum + m.cost, 0) || 1;
  return [...map.values()]
    .map((row) => ({
      ...row,
      tokenShare: totalTokens > 0 ? row.tokens / totalTokens : 0,
      requestShare: row.requests / totalRequests,
      costShare: row.cost / totalCost,
    }))
    .sort((a, b) => b.tokens - a.tokens);
}

export function buildGraph(
  dailyRows: DailyRow[],
  identities: Map<string, ModelIdentity>,
  names: Map<string, string>,
  totalByModel: Map<string, number>,
) {
  const top = [...totalByModel.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, TOP_GRAPH_MODELS)
    .map(([modelKeyValue]) => {
      const identity = identities.get(modelKeyValue)!;
      return { key: modelKeyValue, slug: identity.slug, name: identity.name, company: identity.company, companySlug: identity.companySlug };
    });
  const topKeys = new Set(top.map((row) => row.key));
  const daysMap = new Map<string, {
    date: string; totalTokens: number; values: Record<string, number>; otherTokens: number;
    companies: Record<string, number>; otherCompanies: number;
  }>();
  for (const row of dailyRows) {
    const identity = modelIdentity(row.model, names.get(row.model));
    const key = modelKey(row.model, names.get(row.model));
    const date = new Date(row.day).toISOString().slice(0, 10);
    const day = daysMap.get(date) ?? {
      date, totalTokens: 0, values: {}, otherTokens: 0, companies: {}, otherCompanies: 0,
    };
    const tokens = n(row.tokens);
    day.totalTokens += tokens;
    if (topKeys.has(key)) day.values[key] = (day.values[key] ?? 0) + tokens;
    else day.otherTokens += tokens;
    day.companies[identity.companySlug] = (day.companies[identity.companySlug] ?? 0) + tokens;
    daysMap.set(date, day);
  }
  const allDays = [...daysMap.values()].sort((a, b) => a.date.localeCompare(b.date));
  const companies = [...new Map(
    [...dailyRows].map((row) => {
      const identity = modelIdentity(row.model, names.get(row.model));
      return [identity.companySlug, { slug: identity.companySlug, name: identity.company }] as const;
    }),
  ).values()];
  return { series: top, days: allDays, companySeries: companies, companyDays: allDays };
}

