/**
 * Public data analytics: one aggregated `models` list (cross-provider, display
 * names), stacked daily series for models and companies, company share, model
 * pages and provider breakdown. No user identity leaves this service.
 */
import { prisma } from "./prisma.js";
import {
  buildGraph, buildModels, companyRows, GRAPH_DAYS, modelNameIndex,
  type DailyRow, type ModelRow, type SessionRow,
} from "./public-data-models.js";
import { modelIdentity, modelKey, type ModelIdentity } from "./model-authors.js";

export const DATA_WINDOW_DAYS = 30;

type SummaryRow = {
  requests: number;
  inputtokens: number;
  outputtokens: number;
  cachereadtokens: number;
  cachewritetokens: number;
  cost: number;
  unpricedrequests: number;
};

type ProviderRow = { provider: string; model: string; requests: number; tokens: number; cost: number };
type LocationRow = { location: string | null; requests: number; tokens: number; cost: number };

const n = (value: unknown) => (Number.isFinite(Number(value)) ? Number(value) : 0);

export async function getGatewayData(now = Date.now()) {
  const since = new Date(now - DATA_WINDOW_DAYS * 86400_000);
  const graphSince = new Date(now - GRAPH_DAYS * 86400_000);
  const [summaryRows, modelRows, sessionRows, dailyRows, locationRows] = await Promise.all([
    prisma.$queryRaw<SummaryRow[]>`
      SELECT count(*)::int AS requests, coalesce(sum(input_tokens),0)::int AS inputTokens,
        coalesce(sum(output_tokens),0)::int AS outputTokens, coalesce(sum(cache_read_tokens),0)::int AS cacheReadTokens,
        coalesce(sum(cache_write_tokens),0)::int AS cacheWriteTokens, coalesce(sum(cost),0)::float8 AS cost,
        count(*) FILTER (WHERE unpriced)::int AS unpricedRequests
      FROM requests WHERE timestamp >= ${since}`,
    prisma.$queryRaw<ModelRow[]>`
      SELECT provider, model, count(*)::int AS requests, coalesce(sum(input_tokens+output_tokens),0)::int AS tokens,
        coalesce(sum(input_tokens),0)::int AS inputTokens, coalesce(sum(output_tokens),0)::int AS outputTokens,
        coalesce(sum(cache_read_tokens),0)::int AS cacheReadTokens, coalesce(sum(cache_write_tokens),0)::int AS cacheWriteTokens,
        coalesce(sum(cost),0)::float8 AS cost, avg(latency_ms)::float8 AS avgLatencyMs,
        (percentile_cont(0.5) WITHIN GROUP (ORDER BY ttft_ms))::float8 AS medianTtftMs,
        avg(CASE WHEN output_tokens>0 AND latency_ms>0 THEN output_tokens/(latency_ms/1000.0) END)::float8 AS tokensPerSecond
      FROM requests WHERE timestamp >= ${since} GROUP BY provider, model`,
    prisma.$queryRaw<SessionRow[]>`
      WITH ordered AS (
        SELECT user_id, timestamp, cost, model, input_tokens, output_tokens,
          lag(timestamp) OVER (PARTITION BY user_id ORDER BY timestamp) AS prev
        FROM requests WHERE timestamp >= ${since}
      ), numbered AS (
        SELECT user_id, model, cost, input_tokens + output_tokens AS tokens,
          sum(CASE WHEN prev IS NULL OR timestamp - prev > interval '30 minutes' THEN 1 ELSE 0 END)
            OVER (PARTITION BY user_id ORDER BY timestamp ROWS UNBOUNDED PRECEDING) AS session_num
        FROM ordered
      ), per_session AS (
        SELECT model, user_id, session_num, sum(cost)::float8 AS cost, sum(tokens)::float8 AS tokens
        FROM numbered GROUP BY 1,2,3
      )
      SELECT model, count(*)::int AS sessions, avg(cost)::float8 AS sessioncost,
        avg(tokens)::float8 AS sessiontokens FROM per_session GROUP BY model`,
    prisma.$queryRaw<DailyRow[]>`
      SELECT date_trunc('day', timestamp) AS day, model,
        coalesce(sum(input_tokens + output_tokens),0)::int AS tokens
      FROM requests WHERE timestamp >= ${graphSince} GROUP BY 1,2 ORDER BY 1`,
    prisma.$queryRaw<LocationRow[]>`
      SELECT client_location AS location, count(*)::int AS requests,
        coalesce(sum(input_tokens + output_tokens),0)::int AS tokens,
        coalesce(sum(cost),0)::float8 AS cost
      FROM requests WHERE timestamp >= ${since} GROUP BY client_location ORDER BY requests DESC LIMIT 40`,
  ]);
  const names = await modelNameIndex([...new Set([...modelRows, ...dailyRows].map((r) => r.model))]);
  const sessionMap = new Map(sessionRows.map((row) => [row.model, { ...row, sessioncost: row.sessioncost, sessiontokens: row.sessiontokens }]));
  const models = buildModels(modelRows, names, sessionMap);
  const totalTokens = models.reduce((sum, m) => sum + m.tokens, 0);
  for (const model of models) model.share = totalTokens > 0 ? model.tokens / totalTokens : 0;
  models.sort((a, b) => b.tokens - a.tokens || a.name.localeCompare(b.name));
  const summary = summaryRows[0] ?? {
    requests: 0, inputtokens: 0, outputtokens: 0, cachereadtokens: 0, cachewritetokens: 0, cost: 0, unpricedrequests: 0,
  };
  const inputTokens = n(summary.inputtokens);
  const outputTokens = n(summary.outputtokens);
  const tokens = inputTokens + outputTokens;
  const pricedInput = inputTokens + n(summary.cachereadtokens);
  const identities = new Map<string, ModelIdentity>();
  const totalsByKey = new Map<string, number>();
  for (const model of models) {
    identities.set(model.key, { modelId: model.key, name: model.name, slug: model.slug, company: model.company, companySlug: model.companySlug });
    totalsByKey.set(model.key, model.tokens);
  }
  const graph = buildGraph(dailyRows, identities, names, totalsByKey);
  const graphDays = graph.days.map((day) => {
    const values: Record<string, number> = {};
    for (const [key, tokensValue] of Object.entries(day.values)) {
      const identity = identities.get(key);
      if (identity) values[identity.slug] = tokensValue;
    }
    return {
      date: day.date,
      totalTokens: day.totalTokens,
      values,
      otherTokens: day.otherTokens,
      companyValues: day.companies,
      otherCompanyTokens: day.otherCompanies,
    };
  });
  const companies = companyRows(models, totalTokens);
  const locationMap = new Map<string, { requests: number; tokens: number; cost: number }>();
  for (const row of locationRows) {
    const parts = (row.location ?? "").split(",").map((part) => part.trim()).filter(Boolean);
    const label = parts.length > 1 ? parts[parts.length - 1] : (parts[0] || "Unknown");
    const entry = locationMap.get(label) ?? { requests: 0, tokens: 0, cost: 0 };
    entry.requests += n(row.requests);
    entry.tokens += n(row.tokens);
    entry.cost += n(row.cost);
    locationMap.set(label, entry);
  }
  const locationTotal = [...locationMap.values()].reduce((sum, row) => sum + row.requests, 0) || 1;
  const geographicBreakdown = [...locationMap.entries()]
    .sort((a, b) => b[1].requests - a[1].requests)
    .slice(0, 12)
    .map(([location, row]) => ({
      location, requests: row.requests, tokens: row.tokens, cost: row.cost,
      share: row.requests / locationTotal,
    }));
  return {
    generatedAt: new Date(now).toISOString(),
    windowDays: DATA_WINDOW_DAYS,
    summary: {
      requests: n(summary.requests), tokens, inputTokens, outputTokens,
      cacheReadTokens: n(summary.cachereadtokens), cacheWriteTokens: n(summary.cachewritetokens),
      cost: n(summary.cost), unpricedRequests: n(summary.unpricedrequests),
      costPer1MTokens: tokens > 0 ? (n(summary.cost) / tokens) * 1_000_000 : 0,
      cacheRatio: pricedInput > 0 ? n(summary.cachereadtokens) / pricedInput : 0,
      avgCostPerRequest: n(summary.requests) > 0 ? n(summary.cost) / n(summary.requests) : 0,
    },
    models: models.map(({ key, ...rest }) => rest),
    companies,
    graph: { series: graph.series.map(({ key, ...rest }) => rest), days: graphDays },
    geographicBreakdown,
  };
}

async function dailyTokensFor(keys: Set<string>, since: Date) {
  const rows = await prisma.$queryRaw<DailyRow[]>`
    SELECT date_trunc('day', timestamp) AS day, model,
      coalesce(sum(input_tokens + output_tokens),0)::int AS tokens
    FROM requests WHERE timestamp >= ${since} GROUP BY 1,2 ORDER BY 1`;
  const names = await modelNameIndex([...new Set(rows.map((row) => row.model))]);
  const days = new Map<string, { date: string; tokens: number; values: Record<string, number> }>();
  for (const row of rows) {
    const key = modelKey(row.model, names.get(row.model));
    if (!keys.has(key)) continue;
    const identity = modelIdentity(row.model, names.get(row.model));
    const date = new Date(row.day).toISOString().slice(0, 10);
    const day = days.get(date) ?? { date, tokens: 0, values: {} };
    const tokens = n(row.tokens);
    day.tokens += tokens;
    day.values[identity.slug] = (day.values[identity.slug] ?? 0) + tokens;
    days.set(date, day);
  }
  return [...days.values()].sort((a, b) => a.date.localeCompare(b.date));
}

export async function getCompanyData(companySlug: string, now = Date.now()) {
  const data = await getGatewayData(now);
  const company = data.companies.find((row) => row.slug === companySlug);
  if (!company) return null;
  const models = data.models.filter((model) => model.companySlug === company.slug);
  const keys = new Set(models.map((model) => `${model.companySlug}:${model.slug}`));
  const rawDays = await dailyTokensFor(keys, new Date(now - GRAPH_DAYS * 86400_000));
  const series = models.map((model) => ({
    slug: model.slug, name: model.name, company: model.company, companySlug: model.companySlug,
  }));
  const days = rawDays.map((day) => ({
    date: day.date,
    totalTokens: day.tokens,
    values: day.values,
    otherTokens: 0,
  }));
  return {
    generatedAt: data.generatedAt,
    windowDays: data.windowDays,
    company,
    summary: {
      models: models.length,
      requests: company.requests,
      tokens: company.tokens,
      cost: company.cost,
      tokenShare: company.tokenShare,
      requestShare: company.requestShare,
      costShare: company.costShare,
      cacheRatio: weighted(models, (m) => m.cacheRatio, (m) => m.tokens),
      costPer1MTokens: company.tokens > 0 ? (company.cost / company.tokens) * 1_000_000 : 0,
    },
    models,
    graph: { series, days },
  };
}

export async function getModelData(companySlug: string, modelSlug: string, now = Date.now()) {
  const data = await getGatewayData(now);
  const model = data.models.find((row) => row.companySlug === companySlug && row.slug === modelSlug);
  if (!model) return null;
  const company = data.companies.find((row) => row.slug === companySlug);
  const rawRows = await prisma.$queryRaw<ProviderRow[]>`
    SELECT provider, model, count(*)::int AS requests,
      coalesce(sum(input_tokens + output_tokens),0)::int AS tokens, coalesce(sum(cost),0)::float8 AS cost
    FROM requests WHERE timestamp >= ${new Date(now - DATA_WINDOW_DAYS * 86400_000)}
    GROUP BY provider, model`;
  const names = await modelNameIndex([...new Set(rawRows.map((row) => row.model))]);
  const providerMap = new Map<string, { provider: string; requests: number; tokens: number; cost: number }>();
  for (const row of rawRows) {
    if (modelKey(row.model, names.get(row.model)) !== `${model.companySlug}:${model.slug}`) continue;
    const entry = providerMap.get(row.provider) ?? { provider: row.provider, requests: 0, tokens: 0, cost: 0 };
    entry.requests += n(row.requests);
    entry.tokens += n(row.tokens);
    entry.cost += n(row.cost);
    providerMap.set(row.provider, entry);
  }
  const rawDays = await dailyTokensFor(
    new Set([`${model.companySlug}:${model.slug}`]),
    new Date(now - GRAPH_DAYS * 86400_000),
  );
  return {
    generatedAt: data.generatedAt,
    windowDays: data.windowDays,
    company: { name: company?.name ?? model.company, slug: model.companySlug },
    model,
    providers: [...providerMap.values()].sort((a, b) => b.tokens - a.tokens),
    days: rawDays.map((day) => ({ date: day.date, tokens: day.tokens, totalTokens: day.tokens })),
  };
}

function weighted<T>(rows: T[], value: (row: T) => number, weight: (row: T) => number): number {
  let sum = 0;
  let total = 0;
  for (const row of rows) {
    sum += value(row) * weight(row);
    total += weight(row);
  }
  return total > 0 ? sum / total : 0;
}

