/**
 * `load_skill`: let the model open one skill from the index it was given.
 *
 * The index carries names and descriptions only; the document is long enough that
 * injecting every skill on every request would tax unrelated turns. The prompt
 * tells the model to load one when it applies, and this is the tool that keeps
 * that promise instead of asking the person to type `/skill <slug>` by hand.
 */
import type { ToolDefinition } from "@waypoint/types";
import { prisma } from "./prisma.js";
import { loadSkill } from "../routes/skills.js";

export const LOAD_SKILL_TOOL: ToolDefinition = {
  name: "load_skill",
  description:
    "Read the full instructions for one of the person's skills listed in the skills index. " +
    "Call it with the skill's slug before answering when the skill applies to the request. " +
    "Use only a slug from the index; if the skill is missing, do not invent its contents.",
  parameters: {
    type: "object",
    properties: {
      slug: {
        type: "string",
        description: "The skill slug shown in the skills index, for example 'browser-games'.",
      },
    },
    required: ["slug"],
  },
};

/** `load_skill` is advertised only when there is an active skill to load. */
export async function hasSkills(userId: string): Promise<boolean> {
  try {
    const row = await prisma.skill.findFirst({
      where: { active: true, OR: [{ userId }, { visibility: "public" }] },
      select: { id: true },
    });
    return row !== null;
  } catch {
    // A failed check means no tool, which only costs the model a capability it may not need.
    return false;
  }
}

/** Never throws: a missing or unreadable skill is a result the model can act on. */
export async function loadSkillForTool(
  userId: string,
  args: { slug?: unknown },
): Promise<{ ok: boolean; content: string }> {
  const slug = String(args.slug ?? "").trim().toLowerCase();
  if (!slug) return { ok: false, content: "A skill slug from the skills index is required." };
  const content = await loadSkill(userId, slug);
  if (!content) {
    return { ok: false, content: `No available skill matches "${slug}". Do not invent its instructions.` };
  }
  return { ok: true, content };
}
