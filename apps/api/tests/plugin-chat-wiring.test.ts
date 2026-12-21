//! Installed plugin skills reach chat turns: the chat-shell run route injects personalization,
//! the model can open a skill through `load_skill`, and `/skill <slug>` is not eaten as an
//! unknown local command in the composer.
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";

const { LOAD_SKILL_TOOL, loadSkillForTool } = await import("../src/services/skill-tool.js");
const builtins = readFileSync("apps/api/src/services/agent-builtins.ts", "utf8");
const provider = readFileSync("apps/api/src/services/provider.ts", "utf8");
const runs = readFileSync("apps/api/src/routes/conversation-runs.ts", "utf8");
const skills = readFileSync("apps/api/src/routes/skills.ts", "utf8");
const chat = readFileSync("apps/web/src/pages/QuickChat.tsx", "utf8");
const card = readFileSync("apps/web/src/components/skill-card.tsx", "utf8");

describe("plugin skills in chat", () => {
  test("load_skill takes one slug and rejects an empty one without touching the DB", async () => {
    expect(LOAD_SKILL_TOOL.name).toBe("load_skill");
    expect(LOAD_SKILL_TOOL.parameters.required).toEqual(["slug"]);
    expect(Object.keys(LOAD_SKILL_TOOL.parameters.properties)).toEqual(["slug"]);
    const missing = await loadSkillForTool("user-1", {});
    expect(missing.ok).toBe(false);
    expect(missing.content).toContain("slug");
  });

  test("chat-shell runs inject the same personalization as /v1/chat/completions", () => {
    expect(runs).toContain("personalPrompt(userId, lastUserText(messages), { personalize: true })");
    expect(runs).toContain('{ role: "system", content: personal.system }');
    expect(runs).toContain("messages: [...systemMessages, ...messages]");
  });

  test("load_skill is offered and dispatched like the other gateway built-ins", () => {
    expect(provider).toContain("LOAD_SKILL_TOOL, hasSkills");
    expect(provider).toContain("const wantsSkills = wantsRemember && (await hasSkills(userId!)");
    expect(provider).toContain("if (wantsSkills && !takenNames.has(LOAD_SKILL_TOOL.name)) withBuiltins = [...withBuiltins, LOAD_SKILL_TOOL];");
    expect(builtins).toContain("LOAD_SKILL_TOOL.name");
    expect(builtins).toContain("await loadSkillForTool(scope?.userId ?? \"\", { slug: (args as any)?.slug })");
    expect(skills).toContain("Call load_skill with the slug before answering if it applies.");
  });

  test("the composer lets /skill pass through and skills show the real command", () => {
    expect(chat).toContain('{ name: "skill", description: "Load a skill for this message: /skill <slug> <message>" }');
    expect(chat).toContain('case "skill":');
    expect(chat).not.toContain("Unknown command: /skill");
    expect(card).toContain("/skill {skill.slug}");
  });
});
