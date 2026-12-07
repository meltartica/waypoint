/**
 * Plugins: a named, shareable bundle of skills.
 *
 * The manifest is the JSON a community repository can host and a person can paste. Installing one
 * copies its skills into the caller's own library; it never changes the source plugin.
 */
import { Hono } from "hono";
import { z } from "zod";
import { authMiddleware } from "../middleware/auth.js";
import { encrypt, encryptionAvailable } from "../services/personal-crypto.js";
import {
  BUILTIN_PLUGINS,
  builtinManifest,
  findBuiltinPlugin,
  type BuiltinPlugin,
} from "../services/plugin-builtins.js";
import { installPluginCopy } from "../services/plugin-install.js";
import { manifestSchema, type PluginUi } from "../services/plugin-manifest.js";
import { presentManifest, readManifest, type Manifest } from "../services/plugin-presentation.js";
import { slugify } from "../services/skill-doc.js";
import { prisma } from "../services/prisma.js";

export const pluginRoutes = new Hono();
pluginRoutes.use("*", authMiddleware);

const createSchema = z
  .object({
    manifest: manifestSchema,
    visibility: z.enum(["private", "public"]).optional(),
  })
  .strict();

const patchSchema = z
  .object({
    manifest: manifestSchema.optional(),
    visibility: z.enum(["private", "public"]).optional(),
  })
  .strict();

type PluginRow = {
  id: string;
  userId: string;
  name: string;
  description: string;
  version: string;
  slug: string;
  visibility: string;
  source: string | null;
  hasTheme: boolean;
  skillCount: number;
  installCount: number;
  createdAt: Date;
  updatedAt: Date;
};

const LIST_SELECT = {
  id: true,
  userId: true,
  name: true,
  description: true,
  version: true,
  slug: true,
  visibility: true,
  source: true,
  hasTheme: true,
  skillCount: true,
  installCount: true,
  createdAt: true,
  updatedAt: true,
} as const;

function shape(row: PluginRow, viewerId: string) {
  return {
    id: row.id,
    name: row.name,
    description: row.description,
    version: row.version,
    slug: row.slug,
    visibility: row.visibility,
    mine: row.userId === viewerId,
    hasTheme: row.hasTheme,
    skillCount: row.skillCount,
    installCount: row.installCount,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

function builtinSummary(plugin: BuiltinPlugin) {
  return {
    id: plugin.id,
    name: plugin.name,
    description: plugin.description,
    version: plugin.version,
    slug: plugin.id.replace(/^builtin:/, ""),
    visibility: "public" as const,
    mine: false,
    builtin: true as const,
    hasTheme: !!plugin.theme,
    skillCount: plugin.skills.length,
    installCount: 0,
    createdAt: new Date(0),
    updatedAt: new Date(0),
  };
}

async function uniqueSlug(userId: string, desired: string, ignoreId?: string): Promise<string> {
  const base = slugify(desired);
  let candidate = base;
  for (let n = 2; n < 100; n += 1) {
    const clash = await prisma.plugin.findFirst({
      where: { userId, slug: candidate, ...(ignoreId ? { NOT: { id: ignoreId } } : {}) },
      select: { id: true },
    });
    if (!clash) return candidate;
    candidate = `${base}-${n}`.slice(0, 80);
  }
  return `${base}-${Date.now()}`.slice(0, 80);
}

pluginRoutes.get("/", async (c) => {
  const userId = c.get("userId") as string;
  const scope = c.req.query("scope") ?? "all";
  const where =
    scope === "mine"
      ? { userId }
      : scope === "shared"
        ? { visibility: "public", NOT: { userId } }
        : { OR: [{ userId }, { visibility: "public" }] };
  const [rows, copies] = await Promise.all([
    prisma.plugin.findMany({
      where,
      select: LIST_SELECT,
      orderBy: { updatedAt: "desc" },
      take: 200,
    }),
    prisma.plugin.findMany({ where: { userId, source: { not: null } }, select: { source: true } }),
  ]);
  const installed = new Set(copies.map((copy) => copy.source).filter((source): source is string => !!source));
  const builtins =
    scope === "mine"
      ? []
      : BUILTIN_PLUGINS.map((plugin) => ({ ...builtinSummary(plugin), installed: installed.has(plugin.id) }));
  return c.json({
    success: true,
    data: {
      plugins: [
        ...builtins,
        ...rows.map((row) => ({
          ...shape(row as PluginRow, userId),
          installed: row.source ? installed.has(row.source) : false,
        })),
      ],
      encryptionAvailable: encryptionAvailable(),
    },
  });
});

pluginRoutes.get("/ui", async (c) => {
  const userId = c.get("userId") as string;
  const rows = await prisma.plugin.findMany({
    where: { userId },
    select: { id: true, name: true, manifest: true, source: true },
    orderBy: { updatedAt: "desc" },
    take: 200,
  });
  const plugins: { id: string; name: string; sidebar: PluginUi["sidebar"]; settings: PluginUi["settings"] }[] = [];
  for (const row of rows) {
    try {
      const manifest = presentManifest(row);
      if (manifest.ui) {
        plugins.push({
          id: row.id,
          name: row.name,
          sidebar: manifest.ui.sidebar,
          settings: manifest.ui.settings,
        });
      }
    } catch {
      // An unreadable row is skipped, never a failed sidebar.
    }
  }
  return c.json({ success: true, data: { plugins } });
});

pluginRoutes.get("/:id", async (c) => {
  const userId = c.get("userId") as string;
  const id = c.req.param("id");
  const builtin = findBuiltinPlugin(id);
  if (builtin) {
    return c.json({ success: true, data: { ...builtinSummary(builtin), manifest: builtinManifest(builtin) } });
  }
  const row = await prisma.plugin.findFirst({
    where: { id, OR: [{ userId }, { visibility: "public" }] },
  });
  if (!row) return c.json({ success: false, error: { code: "NOT_FOUND", message: "Plugin not found." } }, 404);
  try {
    return c.json({ success: true, data: { ...shape(row as PluginRow, userId), manifest: presentManifest(row) } });
  } catch {
    return c.json({ success: false, error: { code: "UNREADABLE", message: "The plugin manifest could not be read." } }, 422);
  }
});

pluginRoutes.post("/", async (c) => {
  const userId = c.get("userId") as string;
  if (!encryptionAvailable()) {
    return c.json({ success: false, error: { code: "ENCRYPTION_UNAVAILABLE", message: "Plugins cannot be saved: this gateway has no PERSONALIZATION_KEY set." } }, 503);
  }
  const parsed = createSchema.safeParse(await c.req.json().catch(() => ({})));
  if (!parsed.success) {
    return c.json({ success: false, error: { code: "VALIDATION_ERROR", message: parsed.error.message } }, 400);
  }
  const manifest = parsed.data.manifest;
  const row = await prisma.plugin.create({
    data: {
      userId,
      name: manifest.name,
      description: manifest.description,
      version: manifest.version,
      slug: await uniqueSlug(userId, manifest.name),
      manifest: encrypt(JSON.stringify(manifest)) as string,
      visibility: parsed.data.visibility ?? "private",
      hasTheme: !!manifest.theme,
      skillCount: manifest.skills.length,
    },
    select: LIST_SELECT,
  });
  return c.json({ success: true, data: shape(row as PluginRow, userId) }, 201);
});

pluginRoutes.patch("/:id", async (c) => {
  const userId = c.get("userId") as string;
  const id = c.req.param("id");
  const existing = await prisma.plugin.findFirst({ where: { id, userId } });
  if (!existing) return c.json({ success: false, error: { code: "NOT_FOUND", message: "Plugin not found." } }, 404);
  const parsed = patchSchema.safeParse(await c.req.json().catch(() => ({})));
  if (!parsed.success) {
    return c.json({ success: false, error: { code: "VALIDATION_ERROR", message: parsed.error.message } }, 400);
  }
  if (parsed.data.manifest && !encryptionAvailable()) {
    return c.json({ success: false, error: { code: "ENCRYPTION_UNAVAILABLE", message: "Plugins cannot be saved: this gateway has no PERSONALIZATION_KEY set." } }, 503);
  }
  const manifest = parsed.data.manifest;
  const row = await prisma.plugin.update({
    where: { id },
    data: {
      ...(manifest
        ? {
            name: manifest.name,
            description: manifest.description,
            version: manifest.version,
            manifest: encrypt(JSON.stringify(manifest)) as string,
            hasTheme: !!manifest.theme,
            skillCount: manifest.skills.length,
          }
        : {}),
      ...(parsed.data.visibility ? { visibility: parsed.data.visibility } : {}),
    },
    select: LIST_SELECT,
  });
  return c.json({ success: true, data: shape(row as PluginRow, userId) });
});

pluginRoutes.delete("/:id", async (c) => {
  const userId = c.get("userId") as string;
  const result = await prisma.plugin.deleteMany({ where: { id: c.req.param("id"), userId } });
  if (result.count === 0) return c.json({ success: false, error: { code: "NOT_FOUND", message: "Plugin not found." } }, 404);
  return c.json({ success: true, data: { deleted: true } });
});

pluginRoutes.post("/:id/install", async (c) => {
  const userId = c.get("userId") as string;
  const id = c.req.param("id");
  if (!encryptionAvailable()) {
    return c.json({ success: false, error: { code: "ENCRYPTION_UNAVAILABLE", message: "Plugins cannot be installed: this gateway has no PERSONALIZATION_KEY set." } }, 503);
  }

  const builtin = findBuiltinPlugin(id);
  if (builtin) {
    const result = await installPluginCopy(userId, builtin.id, builtinManifest(builtin));
    if (result.existing) {
      return c.json({ success: false, error: { code: "ALREADY_INSTALLED", message: "This plugin is already installed." } }, 409);
    }
    return c.json({
      success: true,
      data: {
        installed: builtin.skills.length,
        plugin: { ...shape(result.row as PluginRow, userId), installed: true },
      },
    });
  }

  const row = await prisma.plugin.findFirst({ where: { id, visibility: "public" } });
  if (!row) return c.json({ success: false, error: { code: "NOT_FOUND", message: "Plugin not found." } }, 404);
  if (row.userId === userId) {
    return c.json({ success: false, error: { code: "OWN_PLUGIN", message: "This plugin is already yours." } }, 409);
  }

  let manifest: Manifest;
  try {
    manifest = readManifest(row.manifest);
  } catch {
    return c.json({ success: false, error: { code: "UNREADABLE", message: "The plugin manifest could not be read." } }, 422);
  }

  const result = await installPluginCopy(userId, row.id, manifest);
  if (result.existing) {
    return c.json({ success: false, error: { code: "ALREADY_INSTALLED", message: "This plugin is already installed." } }, 409);
  }
  await prisma.plugin.update({ where: { id: row.id }, data: { installCount: { increment: 1 } } });

  return c.json({
    success: true,
    data: {
      installed: manifest.skills.length,
      plugin: { ...shape(result.row as PluginRow, userId), installed: true },
    },
  });
});
