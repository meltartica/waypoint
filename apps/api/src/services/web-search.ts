/**
 * Web search for the QuickChat toggle.
 *
 * Two backends, one interface. **SearXNG is the default** because it needs no key,
 * costs nothing per query, and runs in this stack — and because every keyless
 * alternative was measured and rejected:
 *
 *   - **Public SearXNG instances** are behind bot walls (baresearch.org answers
 *     "Making sure you're not a bot!" to everything).
 *   - **DuckDuckGo's HTML endpoint** allows exactly ONE query per IP, then
 *     returns a 202 challenge page that does not clear after 30s. Verified.
 *   - **Brave's HTML** shows a captcha; **Mojeek** returns 403; **Marginalia**
 *     has no usable JSON.
 *
 * Firecrawl is an optional upgrade for better result quality, selected by the
 * presence of `FIRECRAWL_API_KEY`. It is NOT required.
 */
import { logger } from "@waypoint/utils";
import { settingMs, settingNumber } from "./instance-settings.js";

export interface SearchResult {
  title: string;
  url: string;
  snippet: string;
  /** ISO timestamp when the engine reported one; often absent. */
  publishedAt?: string;
}

export interface SearchResponse {
  query: string;
  /** Which backend actually served this. Surfaced so a result can be judged. */
  backend: "searxng" | "firecrawl";
  results: SearchResult[];
  /** Upstream-reported count when it differs from what we returned. */
  note?: string;
}

/** Search is a latency-sensitive tool call, so it fails fast rather than hanging a turn. */
const SEARCH_TIMEOUT_MS = () => settingMs("webSearch.timeoutMs", 12_000);

/** Enough to answer from, few enough to keep the context sane. */
const MAX_RESULTS = () => settingNumber("webSearch.maxResults", 8);

export function searchBackend(): "searxng" | "firecrawl" | null {
  if (process.env.FIRECRAWL_API_KEY) return "firecrawl";
  if (process.env.SEARXNG_URL) return "searxng";
  return null;
}

/** Strip HTML an engine may have left in a title or snippet. */
function clean(text: unknown): string {
  return String(text ?? "")
    .replace(/<[^>]*>/g, "")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#x27;|&#39;/g, "'")
    .replace(/&nbsp;/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/** One fetch with a hard deadline, so a slow engine cannot stall a chat turn. */
async function fetchWithTimeout(url: string, init: RequestInit = {}): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), SEARCH_TIMEOUT_MS());
  try {
    return await fetch(url, { ...init, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

async function searchSearxng(query: string, limit: number): Promise<SearchResult[]> {
  const base = (process.env.SEARXNG_URL ?? "").replace(/\/$/, "");
  const url = `${base}/search?q=${encodeURIComponent(query)}&format=json&safesearch=0`;

  const res = await fetchWithTimeout(url, {
    headers: { Accept: "application/json", "User-Agent": "Waypoint/1.0" },
  });

  if (!res.ok) {
    throw new Error(`Search backend returned HTTP ${res.status}.`);
  }

  /*
   * A non-JSON body means the instance has the JSON API disabled — the default
   * for SearXNG, and the one setting `docker/searxng/settings.yml` exists to
   * change. Reported explicitly because the raw failure would be a JSON parse
   * error, which points at the wrong thing entirely.
   */
  const contentType = res.headers.get("content-type") ?? "";
  if (!contentType.includes("json")) {
    throw new Error(
      "Search backend returned HTML, not JSON. The SearXNG instance has the JSON format disabled.",
    );
  }

  const data: any = await res.json();
  const rows: any[] = Array.isArray(data?.results) ? data.results : [];

  return rows
    .filter((r) => r?.url)
    .slice(0, limit)
    .map((r) => ({
      title: clean(r.title) || String(r.url),
      url: String(r.url),
      snippet: clean(r.content),
      ...(r.publishedDate ? { publishedAt: String(r.publishedDate) } : {}),
    }));
}

async function searchFirecrawl(query: string, limit: number): Promise<SearchResult[]> {
  const res = await fetchWithTimeout("https://api.firecrawl.dev/v2/search", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${process.env.FIRECRAWL_API_KEY}`,
    },
    body: JSON.stringify({ query, limit }),
  });

  if (!res.ok) {
    throw new Error(`Firecrawl returned HTTP ${res.status}.`);
  }

  const data: any = await res.json();
  const rows: any[] = data?.data?.web ?? data?.data ?? [];

  return rows
    .filter((r) => r?.url)
    .slice(0, limit)
    .map((r) => ({
      title: clean(r.title) || String(r.url),
      url: String(r.url),
      snippet: clean(r.description ?? r.snippet ?? r.markdown ?? "").slice(0, 400),
    }));
}

/**
 * Run a search.
 *
 * Never throws for a backend problem: a search failure inside a tool call must
 * become a tool RESULT the model can read ("search failed, answer without it"),
 * not an exception that kills the whole turn. The user asked a question; losing
 * the answer because a search engine was slow is the worst outcome available.
 */
export async function webSearch(rawQuery: string, limit = MAX_RESULTS()): Promise<SearchResponse> {
  const query = String(rawQuery ?? "").trim();
  const backend = searchBackend();

  if (!backend) {
    return {
      query,
      backend: "searxng",
      results: [],
      note: "Web search is not configured. Set SEARXNG_URL or FIRECRAWL_API_KEY.",
    };
  }
  if (!query) {
    return { query, backend, results: [], note: "Empty query." };
  }

  try {
    const results =
      backend === "firecrawl"
        ? await searchFirecrawl(query, limit)
        : await searchSearxng(query, limit);

    return {
      query,
      backend,
      results,
      ...(results.length === 0 ? { note: `No results for "${query}".` } : {}),
    };
  } catch (err: any) {
    logger.warn(`Web search failed (${backend}): ${err?.message ?? err}`);
    return {
      query,
      backend,
      results: [],
      note: `Search failed: ${err?.message ?? "unknown error"}`,
    };
  }
}

/**
 * Render results as a tool result for the model.
 *
 * Numbered and source-labelled so the model can cite `[1]`, `[2]` rather than
 * paraphrasing unattributed text. The instruction to cite is explicit because a
 * model handed raw snippets tends to blend them into its own voice, which makes
 * a search-backed answer indistinguishable from a hallucinated one.
 */
export function resultsToToolText(response: SearchResponse): string {
  if (response.results.length === 0) {
    return response.note ?? `No results for "${response.query}".`;
  }

  const lines = response.results.map(
    (r, i) => `[${i + 1}] ${r.title}\n${r.url}\n${r.snippet}`,
  );

  return (
    `Search results for "${response.query}" (via ${response.backend}):\n\n` +
    lines.join("\n\n") +
    "\n\nCite the sources you use as [1], [2] and so on, but do not add a source " +
    "list at the end; the interface renders the numbered list. If these do not answer " +
    "the question, say so rather than guessing."
  );
}

/** The tool definition advertised to the model when search is on. */
export const WEB_SEARCH_TOOL = {
  name: "web_search",
  description:
    "Search the public web for current information. Use this for anything that " +
    "may have changed recently, or that you are not confident about. Returns " +
    "titled results with URLs and snippets.",
  parameters: {
    type: "object" as const,
    properties: {
      query: {
        type: "string",
        description: "The search query. Be specific; include names and dates.",
      },
    },
    required: ["query"],
  },
};
