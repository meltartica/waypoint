/**
 * `fetch_url`: read one public web page as readable text.
 *
 * The companion to `web_search`. Search returns snippets, which is often not enough to
 * answer from; this turns a result's URL into the article, without a headless browser and
 * without handing the model raw HTML (which is mostly script tags and navigation).
 *
 * **This is the one gateway tool that makes an outbound request to an address the MODEL
 * chose, from inside the cluster.** Which addresses are allowed is decided in
 * `web-fetch-guard.ts`; here the remaining rules are about the response:
 *
 *  - redirects are followed BY HAND, at most three, re-validating each hop - otherwise a
 *    public URL could 302 the fetch straight into the cluster;
 *  - the body is capped while it streams, the text is capped before it reaches the model,
 *    and anything that is not HTML or plain text is not read at all;
 *  - nothing throws: a refusal, a 404, a timeout and a JavaScript-only page all come back
 *    as a note the model can act on.
 */
import { Readability } from "@mozilla/readability";
import { parseHTML } from "linkedom";
import { logger } from "@waypoint/utils";
import { settingMs } from "./instance-settings.js";
import { assertFetchable } from "./web-fetch-guard.js";

/** One page, as the model receives it. */
export interface FetchedPage {
  /** The URL the model asked for. */
  url: string;
  /** Where it actually ended up, after redirects. */
  finalUrl: string;
  title: string;
  text: string;
  /** True when the text was cut at `MAX_TEXT_CHARS`. */
  truncated: boolean;
  /** Why there is no text, when there is none. */
  note?: string;
}

/** A page larger than this is not an article; stop reading and say so. */
const MAX_BODY_BYTES = 2_000_000;

/** What the model gets. ~6k tokens, which is a long article and a bounded context. */
const MAX_TEXT_CHARS = 24_000;

/** Total budget across redirects, from the same setting search uses. */
const FETCH_TIMEOUT_MS = () => settingMs("webSearch.timeoutMs", 12_000);

const MAX_REDIRECTS = 3;

/** Types we can read as text. Anything else is refused before the body is touched. */
const TEXTUAL = /^text\/html|^text\/plain|^application\/xhtml\+xml|^application\/xml/i;

function charsetOf(contentType: string | null): string {
  const match = /charset=([^;]+)/i.exec(contentType ?? "");
  return (match?.[1] ?? "utf-8").trim().replace(/^["']|["']$/g, "");
}

/** Read at most `MAX_BODY_BYTES`, then stop - a 4GB page must not be buffered. */
async function readCapped(res: Response): Promise<{ body: string; truncated: boolean }> {
  const charset = charsetOf(res.headers.get("content-type"));
  const decoder = (() => {
    try {
      return new TextDecoder(charset);
    } catch {
      // An unknown label is not a reason to fail: utf-8 is what the web actually sends.
      return new TextDecoder("utf-8");
    }
  })();

  if (!res.body) {
    return { body: decoder.decode(await res.arrayBuffer()), truncated: false };
  }

  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let received = 0;
  let truncated = false;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    received += value.byteLength;
    chunks.push(value);
    if (received >= MAX_BODY_BYTES) {
      truncated = true;
      await reader.cancel().catch(() => {});
      break;
    }
  }
  const merged = new Uint8Array(received);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { body: decoder.decode(merged), truncated };
}

/** Last resort: the visible text of the document, with the noise removed. */
function visibleText(document: ReturnType<typeof parseHTML>["document"]): string {
  try {
    for (const node of document.querySelectorAll("script,style,noscript,svg,iframe,form")) {
      node.remove();
    }
    return (document.body?.textContent ?? "").replace(/[ \t]+/g, " ").replace(/\n{3,}/g, "\n\n").trim();
  } catch {
    /*
     * A document with no root element - an empty body, or a response that was not HTML at
     * all - makes linkedom's own `body` getter throw. "No text" is the honest answer; an
     * exception here would turn an unreadable page into a failed tool call.
     */
    return "";
  }
}

/** Trim the article to the cap, at a word boundary, and say whether it was trimmed. */
function clip(text: string, cap = MAX_TEXT_CHARS): { text: string; truncated: boolean } {
  const normalised = text.replace(/\r\n/g, "\n").replace(/[ \t]+$/gm, "").trim();
  if (normalised.length <= cap) return { text: normalised, truncated: false };
  const cut = normalised.slice(0, cap);
  const at = cut.lastIndexOf("\n");
  return { text: (at > cap * 0.8 ? cut.slice(0, at) : cut).trimEnd(), truncated: true };
}

/**
 * HTML to readable text.
 *
 * `Readability` first - it is the reference implementation of "find the article" and
 * strips navigation, footers and sidebars. When it declines (a JSON endpoint, a page made
 * entirely of divs, a plain-text file) the fallback is the document's visible text, which
 * is worse but is still an answer.
 */
export function readableHtml(html: string, url: string): { title: string; text: string } {
  const { document } = parseHTML(html);
  const titleFromDoc = document.querySelector("title")?.textContent?.trim() ?? "";

  try {
    const article = new Readability(document as unknown as Document).parse();
    const text = (article?.textContent ?? "").trim();
    // Readability returns a few hundred characters for a real article and almost nothing
    // for a page it could not parse, so a tiny result is treated as a failure and the
    // fallback runs.
    if (text.length >= 200) return { title: (article?.title || titleFromDoc || url).trim(), text };
  } catch {
    // A malformed document is not a failed fetch; fall through to the plain text.
  }

  return { title: titleFromDoc || url, text: visibleText(document) };
}

/**
 * Fetch one URL and return its readable text.
 *
 * Never throws: a refusal, a 404, a timeout, a PDF and a JS-only page all come back as a
 * `note`, because the model must be able to say "I could not read that page" instead of
 * the whole turn failing on a bad link.
 */
export async function fetchUrl(rawUrl: string): Promise<FetchedPage> {
  const empty = (note: string): FetchedPage => ({ url: rawUrl, finalUrl: rawUrl, title: "", text: "", truncated: false, note });

  let current: string;
  try {
    current = await assertFetchable(rawUrl);
  } catch (err: any) {
    return empty(err?.message ?? "Refused to fetch that address");
  }

  const deadline = Date.now() + FETCH_TIMEOUT_MS();

  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) return empty("The page took too long to answer");

    let res: Response;
    try {
      res = await fetch(current, {
        // Redirects are followed by hand below: `follow` would let a public URL point the
        // next request into the cluster before any check ran.
        redirect: "manual",
        headers: {
          "User-Agent": "Waypoint/1.0 (+https://github.com/meltartica/waypoint)",
          Accept: "text/html,application/xhtml+xml,text/plain;q=0.9,*/*;q=0.5",
        },
        signal: AbortSignal.timeout(remaining),
      });
    } catch (err: any) {
      return empty(err?.name === "TimeoutError" ? "The page took too long to answer" : `Could not reach the page: ${err?.message ?? err}`);
    }

    if (res.status >= 300 && res.status < 400) {
      const location = res.headers.get("location");
      if (!location) return empty(`The page answered ${res.status} with no redirect target`);
      const next = new URL(location, current).toString();
      try {
        current = await assertFetchable(next);
      } catch (err: any) {
        return empty(`That page redirects somewhere this gateway will not fetch: ${err?.message ?? err}`);
      }
      continue;
    }

    if (!res.ok) return empty(`The page answered ${res.status}`);

    const contentType = res.headers.get("content-type");
    if (contentType && !TEXTUAL.test(contentType)) {
      // Say what it is: "a PDF" is a better answer than "no text".
      return empty(`Not a text page (${contentType.split(";")[0]})`);
    }

    let body: string;
    let bodyTruncated = false;
    try {
      const read = await readCapped(res);
      body = read.body;
      bodyTruncated = read.truncated;
    } catch (err: any) {
      return empty(`Could not read the page: ${err?.message ?? err}`);
    }

    // Plain text is already the answer; running it through an HTML parser would only add
    // newlines around every line.
    if (/^text\/plain/i.test(contentType ?? "")) {
      const clipped = clip(body);
      return { url: rawUrl, finalUrl: current, title: current, text: clipped.text, truncated: clipped.truncated || bodyTruncated };
    }

    const { title, text } = readableHtml(body, current);
    const clipped = clip(text);
    if (!clipped.text) {
      return empty("The page has no readable text (it may render entirely in JavaScript)");
    }

    logger.debug(`fetch_url: ${current} → ${clipped.text.length} chars${clipped.truncated ? " (clipped)" : ""}`);
    return { url: rawUrl, finalUrl: current, title, text: clipped.text, truncated: clipped.truncated || bodyTruncated };
  }

  return empty("Too many redirects");
}

/** The tool result the model reads. */
export function pageToToolText(page: FetchedPage): string {
  if (page.note) {
    return (
      `Could not read ${page.url}: ${page.note}. ` +
      "Say so if this matters for the answer, and do not invent the page's contents."
    );
  }
  const header = page.title && page.title !== page.finalUrl ? `${page.title}\n${page.finalUrl}` : page.finalUrl;
  const tail = page.truncated ? "\n\n[Excerpt cut here: the page continues.]" : "";
  return `${header}\n\n${page.text}${tail}\n\nAnswer from this text and cite the URL.`;
}

/** The tool definition advertised to the model when search is on. */
export const FETCH_URL_TOOL = {
  name: "fetch_url",
  description:
    "Read one public web page as plain text. Use it after web_search to read a result " +
    "in full, or when the user gives you a URL. Takes one http(s) URL and returns the " +
    "article text; private, internal and non-text addresses are refused. Pages that " +
    "render entirely in JavaScript come back empty, which is the answer, not an error.",
  parameters: {
    type: "object" as const,
    properties: {
      url: {
        type: "string",
        description: "The absolute http(s) URL to read.",
      },
    },
    required: ["url"],
  },
};
