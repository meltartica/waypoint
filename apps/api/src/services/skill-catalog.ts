/**
 * The public skills.sh leaderboard, and importing one SKILL.md into a person's library.
 *
 * skills.sh's JSON API requires a Vercel OIDC token, which a self-hosted gateway does not have. The
 * public leaderboard is server-rendered HTML, so the popular list is read from that page and cached;
 * the import reads the raw document from the skill's GitHub repository. Nothing is executed: the
 * result is a normal private skill the owner can review and edit.
 */
import { prisma } from "./prisma.js";
import { encrypt, encryptionAvailable } from "./personal-crypto.js";
import { deriveSkill, slugify } from "./skill-doc.js";
import { mapSearchResults, markInstalled, parseCatalog, type CatalogSkill } from "./skill-catalog-parse.js";

const LEADERBOARD_URL = "https://www.skills.sh/";
const SEARCH_URL = "https://www.skills.sh/api/search";
const CACHE_MS = 10 * 60_000;
const SEARCH_CACHE_MS = 5 * 60_000;
const MAX_CONTENT = 200_000;
const UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

let cache: { at: number; skills: CatalogSkill[] } | null = null;
const searchCache = new Map<string, { at: number; skills: CatalogSkill[] }>();

export class CatalogError extends Error {
  constructor(
    public readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

async function fetchCatalog(): Promise<CatalogSkill[]> {
  const response = await fetch(LEADERBOARD_URL, {
    headers: { accept: "text/html", "user-agent": UA },
    signal: AbortSignal.timeout(10_000),
  });
  if (!response.ok) throw new Error(`skills.sh answered ${response.status}`);
  const skills = parseCatalog(await response.text());
  if (skills.length === 0) throw new Error("skills.sh returned no leaderboard rows");
  return skills;
}

/**
 * The full registry search, through the same public endpoint the `skills` CLI uses. No Vercel token:
 * `/api/v1/skills/search` is the authenticated one, `/api/search` is the website/CLI one.
 */
async function searchRegistry(query: string, limit: number): Promise<CatalogSkill[]> {
  const key = `${limit}:${query.toLowerCase()}`;
  const hit = searchCache.get(key);
  if (hit && Date.now() - hit.at < SEARCH_CACHE_MS) return hit.skills;

  const response = await fetch(`${SEARCH_URL}?${new URLSearchParams({ q: query, limit: String(limit) })}`, {
    headers: { accept: "application/json", "user-agent": UA },
    signal: AbortSignal.timeout(10_000),
  });
  if (!response.ok) throw new Error(`skills.sh search answered ${response.status}`);
  const skills = mapSearchResults(await response.json(), limit);
  searchCache.set(key, { at: Date.now(), skills });
  if (searchCache.size > 60) searchCache.delete(searchCache.keys().next().value as string);
  return skills;
}

export async function popularSkills(query: string, limit: number, installed: Iterable<string> = []) {
  const q = query.trim();
  if (q) {
    try {
      return {
        skills: markInstalled(await searchRegistry(q, limit), installed),
        fetchedAt: new Date().toISOString(),
        source: "skills.sh",
      };
    } catch (err) {
      if (!cache) throw new CatalogError(502, err instanceof Error ? err.message : "skills.sh is unavailable");
    }
  }

  if (!cache || Date.now() - cache.at > CACHE_MS) {
    try {
      cache = { at: Date.now(), skills: await fetchCatalog() };
    } catch (err) {
      if (!cache) throw new CatalogError(502, err instanceof Error ? err.message : "skills.sh is unavailable");
    }
  }
  const term = q.toLowerCase();
  const skills = term
    ? cache!.skills.filter((skill) => `${skill.name} ${skill.source} ${skill.slug}`.toLowerCase().includes(term))
    : cache!.skills;
  return { skills: markInstalled(skills.slice(0, limit), installed), fetchedAt: new Date(cache!.at).toISOString(), source: "skills.sh" };
}

async function readRaw(source: string, path: string): Promise<string | null> {
  const response = await fetch(
    `https://raw.githubusercontent.com/${source}/HEAD/${path.split("/").map(encodeURIComponent).join("/")}`,
    { signal: AbortSignal.timeout(8_000) },
  );
  if (response.status === 404) return null;
  if (!response.ok) throw new Error(`GitHub answered ${response.status}`);
  const text = await response.text();
  if (text.length > MAX_CONTENT) throw new CatalogError(413, "That SKILL.md is too large to import.");
  return text;
}

async function findSkillDocument(source: string, skill: string): Promise<string> {

  const direct = await readRaw(source, `skills/${skill}/SKILL.md`);
  if (direct) return direct;
  const root = await readRaw(source, `${skill}/SKILL.md`);
  if (root) return root;

  const [owner, repo] = source.split("/");
  const tree = await fetch(`https://api.github.com/repos/${owner}/${repo}/git/trees/HEAD?recursive=1`, {
    headers: { accept: "application/vnd.github+json", "user-agent": "Waypoint/1.0" },
    signal: AbortSignal.timeout(8_000),
  });
  if (!tree.ok) throw new CatalogError(502, "Could not list that repository.");
  const body = (await tree.json()) as { tree?: { type?: string; path?: string }[] };
  const path = body.tree?.find(
    (entry) => entry.type === "blob" && entry.path?.endsWith(`/${skill}/SKILL.md`),
  )?.path;
  if (!path) throw new CatalogError(404, "That skill has no SKILL.md in its repository.");
  const nested = await readRaw(source, path);
  if (!nested) throw new CatalogError(404, "That skill has no SKILL.md in its repository.");
  return nested;
}

async function uniqueSlug(userId: string, desired: string): Promise<string> {
  const base = slugify(desired);
  const clash = await prisma.skill.findFirst({ where: { userId, slug: base }, select: { id: true } });
  return clash ? `${base}-${Date.now()}`.slice(0, 80) : base;
}

export async function importCatalogSkill(userId: string, source: string, skill: string) {
  if (!encryptionAvailable()) {
    throw new CatalogError(503, "Skills cannot be saved: this gateway has no PERSONALIZATION_KEY set.");
  }
  const mustBeNew = await prisma.skill.findFirst({ where: { userId, slug: slugify(skill) }, select: { id: true } });
  if (mustBeNew) throw new CatalogError(409, "That skill is already in your library.");

  const content = await findSkillDocument(source, skill);
  const derived = deriveSkill(content, skill);
  const row = await prisma.skill.create({
    data: {
      userId,
      name: derived.name,
      description: derived.description,
      content: encrypt(content) as string,
      visibility: "private",
      active: true,
      slug: await uniqueSlug(userId, skill),
    },
    select: { id: true, name: true, slug: true },
  });
  return { ...row, source };
}
