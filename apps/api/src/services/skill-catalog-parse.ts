/**
 * Parse the server-rendered skills.sh leaderboard. Kept separate from the importer so the row
 * contract can be tested without Prisma or a network call.
 */
import { parseHTML } from "linkedom";
import { slugify } from "./skill-doc.js";

export interface CatalogSkill {
  rank: number;
  id: string;
  name: string;
  source: string;
  slug: string;
  installs: string;
  url: string;
  installed?: boolean;
}

/** Mark the rows whose slug is already in this person's library, so Add is not offered twice. */
export function markInstalled(skills: CatalogSkill[], installedSlugs: Iterable<string>): CatalogSkill[] {
  const installed = new Set(installedSlugs);
  return skills.map((skill) => ({ ...skill, installed: installed.has(slugify(skill.slug)) }));
}

/** `1214145` -> `1.2M`, the form the leaderboard rows already use. */
export function formatInstalls(value: number): string {
  if (!Number.isFinite(value) || value <= 0) return "";
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(1)}M`;
  if (value >= 1_000) return `${(value / 1_000).toFixed(1)}K`;
  return String(Math.trunc(value));
}

/** Map the public `/api/search` rows (the endpoint the `skills` CLI itself uses). */
export function mapSearchResults(body: unknown, limit: number): CatalogSkill[] {
  const rows = (body as { skills?: unknown } | null)?.skills;
  if (!Array.isArray(rows)) return [];
  return rows.slice(0, limit).flatMap((raw, index) => {
    const row = raw as {
      id?: string;
      source?: string;
      skillId?: string;
      name?: string;
      installs?: number;
    };
    if (!row.id || !row.source) return [];
    const slug = row.skillId ?? row.id.split("/").slice(2).join("/");
    if (!slug) return [];
    return [{
      rank: index + 1,
      id: row.id,
      name: row.name || slug,
      source: row.source,
      slug,
      installs: formatInstalls(Number(row.installs ?? 0)),
      url: `https://www.skills.sh/${row.id}`,
    }];
  });
}

export function parseCatalog(html: string): CatalogSkill[] {
  const { document } = parseHTML(html);
  const seen = new Set<string>();
  const out: CatalogSkill[] = [];
  for (const anchor of document.querySelectorAll('a[href^="/"]')) {
    const href = anchor.getAttribute("href") ?? "";
    const match = /^\/([^/]+)\/([^/]+)\/([^/]+)$/.exec(href);
    if (!match) continue;
    const [, owner, repo, slug] = match;
    const source = `${owner}/${repo}`;
    const id = `${source}/${slug}`;
    if (seen.has(id)) continue;
    seen.add(id);
    const name = anchor.querySelector("h3")?.textContent?.trim() || slug;
    const text = anchor.textContent?.replace(/\s+/g, " ").trim() ?? "";
    const installs = /(\d[\d.,]*\s*[KMB]?)\s*$/i.exec(text)?.[1]?.trim() ?? "";
    out.push({ rank: out.length + 1, id, name, source, slug, installs, url: `https://www.skills.sh${href}` });
  }
  return out;
}
