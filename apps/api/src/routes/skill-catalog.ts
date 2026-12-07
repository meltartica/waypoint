/** `/skills/catalog` — popular skills from skills.sh, and importing one into the signed-in library. */
import { Hono } from "hono";
import { z } from "zod";
import { authMiddleware } from "../middleware/auth.js";
import { prisma } from "../services/prisma.js";
import { CatalogError, importCatalogSkill, popularSkills } from "../services/skill-catalog.js";

export const skillCatalogRoutes = new Hono();
skillCatalogRoutes.use("*", authMiddleware);

const importSchema = z.object({
  source: z
    .string()
    .trim()
    .regex(/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/, "Expected a GitHub owner/repository."),
  skill: z
    .string()
    .trim()
    .min(1)
    .max(120)
    .regex(/^[A-Za-z0-9._-]+$/, "Expected a skill slug."),
});

skillCatalogRoutes.get("/", async (c) => {
  const requested = Number(c.req.query("limit") ?? 60);
  const limit = Number.isFinite(requested) ? Math.min(100, Math.max(1, Math.trunc(requested))) : 60;
  try {
    const userId = c.get("userId") as string;
    const owned = await prisma.skill.findMany({ where: { userId }, select: { slug: true } });
    const skills = await popularSkills(
      c.req.query("q") ?? "",
      limit,
      owned.map((skill) => skill.slug),
    );
    return c.json({ success: true, data: skills });
  } catch (err) {
    const status = err instanceof CatalogError ? err.status : 502;
    return c.json(
      { success: false, error: { code: "CATALOG_UNAVAILABLE", message: err instanceof Error ? err.message : "skills.sh is unavailable." } },
      status as 400,
    );
  }
});

skillCatalogRoutes.post("/import", async (c) => {
  const parsed = importSchema.safeParse(await c.req.json().catch(() => ({})));
  if (!parsed.success) {
    return c.json({ success: false, error: { code: "VALIDATION_ERROR", message: parsed.error.message } }, 400);
  }
  try {
    const skill = await importCatalogSkill(
      c.get("userId") as string,
      parsed.data.source,
      parsed.data.skill,
    );
    return c.json({ success: true, data: skill }, 201);
  } catch (err) {
    const status = err instanceof CatalogError ? err.status : 502;
    return c.json(
      { success: false, error: { code: "IMPORT_FAILED", message: err instanceof Error ? err.message : "That skill could not be imported." } },
      status as 400,
    );
  }
});
