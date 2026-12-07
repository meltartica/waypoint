/** Installing a plugin: create the private owner copy and its skills, once per source. */
import { encrypt } from "./personal-crypto.js";
import type { PluginManifest } from "./plugin-manifest.js";
import { slugify } from "./skill-doc.js";
import { prisma } from "./prisma.js";

async function uniquePluginSlug(userId: string, desired: string): Promise<string> {
  const base = slugify(desired);
  let candidate = base;
  for (let n = 2; n < 100; n += 1) {
    const clash = await prisma.plugin.findFirst({ where: { userId, slug: candidate }, select: { id: true } });
    if (!clash) return candidate;
    candidate = `${base}-${n}`.slice(0, 80);
  }
  return `${base}-${Date.now()}`.slice(0, 80);
}

async function uniqueSkillSlug(userId: string, desired: string): Promise<string> {
  const base = slugify(desired);
  let candidate = base;
  for (let n = 2; n < 100; n += 1) {
    const clash = await prisma.skill.findFirst({ where: { userId, slug: candidate }, select: { id: true } });
    if (!clash) return candidate;
    candidate = `${base}-${n}`.slice(0, 80);
  }
  return `${base}-${Date.now()}`.slice(0, 80);
}

export async function installPluginCopy(userId: string, sourceId: string, manifest: PluginManifest) {
  const existing = await prisma.plugin.findFirst({
    where: { userId, source: sourceId },
    select: { id: true },
  });
  if (existing) return { existing: true as const, row: null };

  const row = await prisma.$transaction(async (tx) => {
    const copy = await tx.plugin.create({
      data: {
        userId,
        name: manifest.name,
        description: manifest.description,
        version: manifest.version,
        slug: await uniquePluginSlug(userId, manifest.name),
        manifest: encrypt(JSON.stringify(manifest)) as string,
        visibility: "private",
        source: sourceId,
        hasTheme: !!manifest.theme,
        skillCount: manifest.skills.length,
      },
    });
    for (const skill of manifest.skills) {
      await tx.skill.create({
        data: {
          userId,
          name: skill.name,
          description: skill.description,
          content: encrypt(skill.content) as string,
          visibility: "private",
          active: true,
          pluginId: copy.id,
          slug: await uniqueSkillSlug(userId, skill.name),
        },
      });
    }
    return copy;
  });
  return { existing: false as const, row };
}
