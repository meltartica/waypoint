/**
 * Provider logos, fetched once from models.dev and served from here.
 *
 * The console needs a mark per provider, and it used to get them two ways: bundled SVG imports for
 * the twelve Waypoint providers, and nothing at all for any other id. models.dev publishes one at
 * `https://models.dev/logos/{provider}.svg`, and a `<img>` cannot carry the console's bearer token,
 * so proxying them through the API is the shape that works:
 *
 *   browser -> GET /api/logos/openai.svg -> this table -> (miss) models.dev -> cache
 *
 * Three things this deliberately does NOT do:
 *
 * - **It does not fetch per page load.** The bytes live in `provider_logos`; a console reload is a
 *   local read, and the response carries a day of `Cache-Control`, so a browser asks once.
 * - **It does not trust what comes back.** A 200 that is not an SVG is refused rather than stored -
 *   an error page cached under an image URL is an unrecoverable mark, and it would survive every
 *   later fetch because the row now exists.
 * - **It does not fail a page.** A provider models.dev has no logo for, or an unreachable upstream,
 *   answers "no logo" and the UI keeps its own fallback.
 */
import { prisma } from "./prisma.js";
import { logger } from "@waypoint/utils";

const LOGO_BASE = "https://models.dev/logos";

/**
 * LobeHub's icon set, as the second source.
 *
 * models.dev answers a 200 with a GENERIC SPARKLE for any provider it has no mark for - `together`,
 * `moonshot`, `novita` all came back as the same 1.4 KB placeholder, which is what "the logo does not
 * load" looked like in the UI: a grey glyph that says nothing about which provider the row is.
 * LobeHub publishes a mark for essentially every provider (and model), so a placeholder is worth a
 * second lookup before giving up. jsDelivr rather than unpkg because it serves `@latest` with a long
 * cache and no redirect chain.
 */
const LOBEHUB_BASE = "https://cdn.jsdelivr.net/npm/@lobehub/icons-static-svg@latest/icons";

/**
 * models.dev ids whose LobeHub slug differs.
 *
 * The smallest list that covers the providers this gateway actually surfaces; everything else is
 * tried under its own id, which is what both catalogues agree on most of the time.
 */
const LOBEHUB_SLUGS: Record<string, string[]> = {
  zhipuai: ["zhipu"],
  "zhipuai-coding-plan": ["zhipu"],
  zai: ["zai", "zhipu"],
  "zai-coding-plan": ["zai", "zhipu"],
  githubcopilot: ["github"],
  "github-copilot": ["github"],
  "fireworks-ai": ["fireworks"],
  "moonshot-ai": ["moonshot"],
  "deepseek-web": ["deepseek"],
};

/**
 * models.dev's placeholder mark, by a marker inside its path data.
 *
 * Matched on the drawing rather than on the byte length: a length check would pass a real logo that
 * happened to be the same size and reject the placeholder the day it gains a byte.
 */
const PLACEHOLDER_MARKER = "M9.8132 15.9038";

/** A mark is a few hundred bytes; anything near this is an error page. */
const MAX_BYTES = 64 * 1024;

/**
 * A slug is a provider id, so the character set is deliberately narrow.
 *
 * It reaches a filesystem-shaped URL upstream and a cache key here, so anything else (`..`, a
 * slash, a percent escape) is refused rather than escaped.
 */
export function isLogoSlug(slug: string): boolean {
  return /^[a-z0-9][a-z0-9._-]{0,63}$/.test(slug);
}

/** The upstream URL for a slug. Exported for the test that pins the base. */
export function logoUrl(slug: string): string {
  return `${LOGO_BASE}/${slug}.svg`;
}

/** True for models.dev's generic sparkle - a real SVG, but not this provider's mark. */
export function isPlaceholder(svg: string): boolean {
  return svg.includes(PLACEHOLDER_MARKER);
}

/**
 * The LobeHub slugs to try for a provider, most specific first.
 *
 * The provider's own id, then any alias, then the id without a `-coding-plan` suffix (a plan is an
 * account type, not a brand). Deduped, because an alias can equal the id (`zai`).
 */
export function lobeSlugs(slug: string): string[] {
  const candidates = [slug, ...(LOBEHUB_SLUGS[slug] ?? []), slug.replace(/-coding-plan$/, "")];
  return [...new Set(candidates.map((value) => value.toLowerCase()).filter(Boolean))];
}

/** Fetch one SVG, validated. Null for a miss, a non-SVG, or a placeholder. */
async function fetchLogo(url: string): Promise<string | null> {
  try {
    const response = await fetch(url, {
      headers: { accept: "image/svg+xml" },
      signal: AbortSignal.timeout(10_000),
    });
    if (!response.ok) return null;
    const body = await response.text();
    if (body.length > MAX_BYTES || !isSvg(body, response.headers.get("content-type"))) return null;
    return isPlaceholder(body) ? null : body;
  } catch {
    return null;
  }
}

/**
 * Whether a body is an SVG.
 *
 * Both checks, because either alone is wrong: the declaration catches an HTML error page, and the
 * content-type catches a JSON refusal that happens to start with `<`.
 */
export function isSvg(body: string, contentType: string | null): boolean {
  if (!/svg/i.test(contentType ?? "")) return false;
  const head = body.trimStart().slice(0, 200).toLowerCase();
  return head.startsWith("<svg") || (head.startsWith("<?xml") && head.includes("<svg"));
}

export interface CachedLogo {
  /** The models.dev provider id, which is also the file name and the primary key. */
  provider: string;
  svg: string;
  fetchedAt: Date;
}

/** A logo from the table, or null when there is none yet. No network. */
export async function cachedLogo(slug: string): Promise<CachedLogo | null> {
  if (!isLogoSlug(slug)) return null;
  try {
    return await prisma.providerLogo.findUnique({ where: { provider: slug } });
  } catch {
    return null;
  }
}

/**
 * The logo for a slug: cached, or fetched and stored, or null.
 *
 * Never throws. A missing logo is a cosmetic gap on one row; an exception here would be a 500 on an
 * image request, which a browser reports as a broken page.
 */
export async function logoFor(slug: string, opts?: { refresh?: boolean }): Promise<CachedLogo | null> {
  if (!isLogoSlug(slug)) return null;

  if (!opts?.refresh) {
    const hit = await cachedLogo(slug);
    if (hit) return hit;
  }

  try {
    /*
     * models.dev first (it is the catalogue this app already depends on), then LobeHub for anything
     * it answers with the placeholder or a miss. Nothing is stored unless it is a real mark: a cached
     * sparkle is worse than no row at all, because the row then blocks every later retry.
     */
    let body = await fetchLogo(logoUrl(slug));
    if (!body) {
      for (const candidate of lobeSlugs(slug)) {
        body = await fetchLogo(`${LOBEHUB_BASE}/${candidate}.svg`);
        if (body) break;
      }
    }
    if (!body) return null;

    // Upsert, not create: two requests can race a cold cache, and a 500 on an image is worse than
    // one redundant write.
    return await prisma.providerLogo.upsert({
      where: { provider: slug },
      create: { provider: slug, svg: body },
      update: { svg: body, fetchedAt: new Date() },
    });
  } catch (err: any) {
    logger.warn(`provider logo ${slug} could not be fetched: ${err?.message ?? err}`);
    return null;
  }
}

/**
 * Warm the cache for the providers this instance actually routes.
 *
 * Called after a price sync, where the same upstream is already being read: a logo fetched now is a
 * logo the first console visit does not have to wait for on a cold start.
 */
export async function syncProviderLogos(slugs: string[]): Promise<number> {
  let stored = 0;
  for (const slug of new Set(slugs)) {
    if (!isLogoSlug(slug)) continue;
    const logo = await logoFor(slug);
    if (logo) stored += 1;
  }
  return stored;
}
