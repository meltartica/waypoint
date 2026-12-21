import { Hono } from "hono";
import { z } from "zod";
import { prisma } from "../services/prisma.js";
import { authMiddleware } from "../middleware/auth.js";
import { decryptSafe, encrypt, encryptionAvailable } from "../services/personal-crypto.js";
import { deriveSkill, slugify } from "../services/skill-doc.js";

/*
 * Skills: a SKILL.md bundle a user can keep for themselves or publish.
 *
 * The format is deliberately not invented here. A skill is a markdown document
 * with YAML front matter carrying `name` and `description`, which is what every
 * agent that reads skills already expects. Storing the document whole, front
 * matter included, means exporting one is a download and importing one is the
 * same paste it took to write it.
 *
 * Visibility is per skill: `public` means other accounts can list it and use it,
 * it does NOT mean anonymous callers can read it. The owner row is kept even for
 * public skills so the list can say who wrote one.
 */

export const skillRoutes = new Hono();
skillRoutes.use("*", authMiddleware);

const MAX_CONTENT = 200_000;
const MAX_DESCRIPTION = 1_000;
const MAX_SLUG = 80;

const slugPattern = /^[a-z0-9][a-z0-9-]{0,79}$/;

const skillSchema = z.object({
  name: z.string().trim().min(1, "Give the skill a name.").max(200).optional(),
  description: z.string().trim().max(MAX_DESCRIPTION).optional(),
  content: z.string().trim().min(1, "Paste the skill document.").max(MAX_CONTENT),
  visibility: z.enum(["private", "public"]).optional(),
  active: z.boolean().optional(),
  slug: z.string().trim().max(MAX_SLUG).optional(),
});

const patchSchema = z
  .object({
    name: z.string().trim().min(1, "Give the skill a name.").max(200).optional(),
    description: z.string().trim().max(MAX_DESCRIPTION).optional(),
    content: z.string().trim().min(1).max(MAX_CONTENT).optional(),
    visibility: z.enum(["private", "public"]).optional(),
    active: z.boolean().optional(),
  })
  .refine(
    (v) =>
      v.name !== undefined ||
      v.description !== undefined ||
      v.content !== undefined ||
      v.visibility !== undefined ||
      v.active !== undefined,
    { message: "Nothing to update." },
  );

type SkillRow = {
  id: string;
  userId: string;
  name: string;
  description: string;
  content: string;
  visibility: string;
  active: boolean;
  slug: string;
  usedCount: number;
  lastUsed: Date | null;
  createdAt: Date;
  updatedAt: Date;
};

function shape(row: SkillRow, viewerId: string) {
  return {
    id: row.id,
    name: row.name,
    description: row.description,
    content: decryptSafe(row.content) ?? "",
    visibility: row.visibility,
    active: row.active,
    slug: row.slug,
    usedCount: row.usedCount,
    lastUsed: row.lastUsed,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    mine: row.userId === viewerId,
  };
}

async function uniqueSlug(userId: string, desired: string, ignoreId?: string): Promise<string> {
  const base = slugify(desired);
  let candidate = base;
  for (let n = 2; n < 100; n += 1) {
    const clash = await prisma.skill.findFirst({
      where: { userId, slug: candidate, ...(ignoreId ? { id: { not: ignoreId } } : {}) },
      select: { id: true },
    });
    if (!clash) return candidate;
    candidate = `${base}-${n}`.slice(0, MAX_SLUG);
  }
  return `${base}-${Date.now()}`.slice(0, MAX_SLUG);
}

/** Every skill this user owns, plus every public skill anyone else published. */
skillRoutes.get("/", async (c) => {
  const userId = c.get("userId") as string;
  const scope = c.req.query("scope") ?? "all";
  const mineOnly = scope === "mine";
  const sharedOnly = scope === "shared";

  const rows = await prisma.skill.findMany({
    where: mineOnly
      ? { userId, pluginId: null }
      : sharedOnly
        ? { visibility: "public", NOT: { userId } }
        : { OR: [{ userId }, { visibility: "public" }] },
    orderBy: [{ updatedAt: "desc" }],
    take: 500,
  });

  return c.json({
    success: true,
    data: { skills: rows.map((row) => shape(row as SkillRow, userId)), encryptionAvailable: encryptionAvailable() },
  });
});

skillRoutes.get("/:id", async (c) => {
  const userId = c.get("userId") as string;
  const row = await prisma.skill.findFirst({
    where: { id: c.req.param("id"), OR: [{ userId }, { visibility: "public" }] },
  });
  // 404 rather than 403 for a private skill someone else owns: a 403 would
  // confirm that the row exists.
  if (!row) {
    return c.json({ success: false, error: { code: "NOT_FOUND", message: "Skill not found." } }, 404);
  }
  return c.json({ success: true, data: shape(row as SkillRow, userId) });
});

skillRoutes.post("/", async (c) => {
  const userId = c.get("userId") as string;
  if (!encryptionAvailable()) {
    return c.json(
      {
        success: false,
        error: {
          code: "ENCRYPTION_UNAVAILABLE",
          message:
            "Skills cannot be saved: the server has no PERSONALIZATION_KEY set. Ask the operator to configure one.",
        },
      },
      503,
    );
  }

  const parsed = skillSchema.safeParse(await c.req.json().catch(() => ({})));
  if (!parsed.success) {
    return c.json(
      { success: false, error: { code: "VALIDATION_ERROR", message: parsed.error.message } },
      400,
    );
  }

  const { name, description } = deriveSkill(
    parsed.data.content,
    parsed.data.name,
    parsed.data.description,
  );
  const requestedSlug = parsed.data.slug ?? name;
  if (parsed.data.slug && !slugPattern.test(parsed.data.slug)) {
    return c.json(
      {
        success: false,
        error: {
          code: "VALIDATION_ERROR",
          message: "A slug may only contain lowercase letters, numbers and dashes.",
        },
      },
      400,
    );
  }

  const slug = await uniqueSlug(userId, requestedSlug);
  const row = await prisma.skill.create({
    data: {
      userId,
      name,
      description,
      content: encrypt(parsed.data.content) as string,
      visibility: parsed.data.visibility ?? "private",
      active: parsed.data.active ?? true,
      slug,
    },
  });

  return c.json({ success: true, data: shape(row as SkillRow, userId) }, 201);
});

skillRoutes.patch("/:id", async (c) => {
  const userId = c.get("userId") as string;
  const id = c.req.param("id");

  const existing = await prisma.skill.findFirst({
    where: { id, userId },
    select: { id: true, name: true, content: true },
  });
  if (!existing) {
    return c.json({ success: false, error: { code: "NOT_FOUND", message: "Skill not found." } }, 404);
  }

  const parsed = patchSchema.safeParse(await c.req.json().catch(() => ({})));
  if (!parsed.success) {
    return c.json(
      { success: false, error: { code: "VALIDATION_ERROR", message: parsed.error.message } },
      400,
    );
  }

  const touchesContent = parsed.data.content !== undefined;
  if (touchesContent && !encryptionAvailable()) {
    return c.json(
      {
        success: false,
        error: {
          code: "ENCRYPTION_UNAVAILABLE",
          message:
            "Skills cannot be saved: the server has no PERSONALIZATION_KEY set. Ask the operator to configure one.",
        },
      },
      503,
    );
  }

  const nextContent = parsed.data.content ?? decryptSafe(existing.content) ?? "";
  const derived = deriveSkill(nextContent, parsed.data.name, parsed.data.description);

  const result = await prisma.skill.updateMany({
    where: { id, userId },
    data: {
      name: derived.name,
      description: derived.description,
      ...(parsed.data.content !== undefined ? { content: encrypt(parsed.data.content) as string } : {}),
      ...(parsed.data.visibility !== undefined ? { visibility: parsed.data.visibility } : {}),
      ...(parsed.data.active !== undefined ? { active: parsed.data.active } : {}),
    },
  });
  if (result.count === 0) {
    return c.json({ success: false, error: { code: "NOT_FOUND", message: "Skill not found." } }, 404);
  }

  const row = await prisma.skill.findFirst({ where: { id, userId } });
  return c.json({ success: true, data: shape(row as SkillRow, userId) });
});

skillRoutes.delete("/:id", async (c) => {
  const userId = c.get("userId") as string;
  const result = await prisma.skill.deleteMany({ where: { id: c.req.param("id"), userId } });
  if (result.count === 0) {
    return c.json({ success: false, error: { code: "NOT_FOUND", message: "Skill not found." } }, 404);
  }
  return c.json({ success: true, data: { deleted: true } });
});

/**
 * Hand a skill to the model by name or slug. Public skills someone else wrote
 * are usable; a private one that is not yours is not found.
 */
export async function loadSkill(userId: string, reference: string): Promise<string | null> {
  try {
    const row = await prisma.skill.findFirst({
      where: {
        active: true,
        AND: [
          { OR: [{ userId }, { visibility: "public" }] },
          { OR: [{ slug: reference }, { name: reference }] },
        ],
      },
      orderBy: [{ userId: "asc" }],
    });
    if (!row) return null;
    const content = decryptSafe(row.content);
    if (!content) return null;
    await prisma.skill.updateMany({
      where: { id: row.id },
      data: { usedCount: { increment: 1 }, lastUsed: new Date() },
    });
    return content;
  } catch {
    return null;
  }
}

/** The catalogue the model sees: names and descriptions, never the documents. */
export async function loadSkillIndex(userId: string): Promise<string | null> {
  try {
    const rows = await prisma.skill.findMany({
      where: { active: true, OR: [{ userId }, { visibility: "public" }] },
      orderBy: [{ updatedAt: "desc" }],
      take: 60,
      select: { name: true, description: true, slug: true },
    });
    if (rows.length === 0) return null;
    const lines = rows.map((row) => `- ${row.name} (/skill ${row.slug}): ${row.description || "no description"}`);
    return [
      "Skills you can load when one of them fits the request:",
      ...lines,
      "Call load_skill with the slug before answering if it applies. If load_skill is not available, ask the person to send /skill <slug>.",
    ].join("\n");
  } catch {
    return null;
  }
}
