/**
 * The provider catalogue: every provider models.dev describes, not just the ones with a spec here.
 *
 * Written from the SAME payload the price sync already downloads, because a second fetch of a
 * 6.8 MB document would be the expensive half of a daily job done twice. This is metadata only -
 * id, name, documented base URL, docs link, env var names - and the Providers page is its reader:
 * "does this gateway support X" should get an answer, and an OpenAI-shaped provider can be routed
 * to today through the generic adapter with just a key and an endpoint.
 *
 * Split from `pricing.ts` for the file budget, and it is a real seam: that file owns prices, this
 * one owns what a provider IS.
 */
import type { Prisma } from "@prisma/client";
import { prisma } from "./prisma.js";

/** The subset of a models.dev provider entry this file keeps. */
export interface CatalogProviderMeta {
  name?: string;
  api?: string;
  doc?: string;
  npm?: string;
  env?: unknown;
}

export interface CatalogProviderRow {
  id: string;
  name: string;
  api: string | null;
  doc: string | null;
  npm: string | null;
  env: Prisma.InputJsonValue;
}

/**
 * Map the catalog document to rows.
 *
 * `name` falls back to the id rather than being dropped: an unnamed provider still has to appear
 * in a list, and its id is what an account stores.
 */
export function catalogProviderRows(catalog: Record<string, CatalogProviderMeta>): CatalogProviderRow[] {
  return Object.entries(catalog).map(([id, entry]) => ({
    id,
    name: entry.name ?? id,
    api: entry.api ?? null,
    doc: entry.doc ?? null,
    npm: entry.npm ?? null,
    env: (entry.env ?? null) as Prisma.InputJsonValue,
  }));
}

/**
 * Upsert every row.
 *
 * One statement each: `createMany` cannot express "update name/api/doc", and ~330 rows on a daily
 * job is small enough that the round trips cost less than the machinery to batch them.
 */
export async function writeCatalogProviders(rows: CatalogProviderRow[]): Promise<number> {
  for (const row of rows) {
    await prisma.catalogProvider.upsert({ where: { id: row.id }, create: row, update: row });
  }
  return rows.length;
}
