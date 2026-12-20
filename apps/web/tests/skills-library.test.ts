/**
 * The skills page is a library, not only a CRUD list: personal, shared and skills.sh tabs, with the
 * popular rows importing a SKILL.md into the private library. Scheduled tasks' long forms use the
 * responsive dialog so a phone gets the drawer.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";

const skills = readFileSync("apps/web/src/pages/Skills.tsx", "utf8");
const hooks = readFileSync("apps/web/src/hooks/usePersonalization.ts", "utf8");
const sections = readFileSync("apps/web/src/components/skill-sections.tsx", "utf8");
const layout = readFileSync("apps/web/src/components/Layout.tsx", "utf8");
const tasks = readFileSync("apps/web/src/pages/Tasks.tsx", "utf8");

describe("the skills library", () => {
  test("has personal, shared and popular shelves", () => {
    expect(skills).toContain('title="Saved"');
    expect(skills).toContain('title="Library"');
    expect(skills).toContain("<CatalogSkillSection");
    expect(sections).toContain("const PREVIEW = 5");
    expect(sections).toContain("SearchBox");
    expect(sections).toContain("<Empty>");
    expect(sections).toContain("<SectionHeader");
    expect(sections).toContain("Show more");
    expect(sections).toContain("h-[min(85dvh,42rem)]");
  });

  test("lets non-chat pages scroll inside the shell", () => {
    expect(layout).toContain('pathname === "/" ? (');
    expect(layout).toContain("viewportClassName=");
  });

  test("imports a popular SKILL.md through the catalog endpoint", () => {
    expect(hooks).toContain("/skills/catalog/import");
    expect(hooks).toContain("/skills/catalog");
  });

  test("shows Added instead of Add for a skill already in the library", () => {
    const card = readFileSync("apps/web/src/components/skill-card.tsx", "utf8");
    expect(card).toContain("skill.installed");
    expect(card).toContain("Added");
    expect(hooks).toContain('queryKey: ["skill-catalog"]');
  });
});

describe("the scheduled task dialogs", () => {
  test("use the standard responsive dialog with a scrollable body and compact fields", () => {
    expect(tasks).toContain("<ResponsiveDialog");
    expect(tasks).toContain("<ResponsiveDialogContent className=\"sm:max-w-xl\">");
    expect(tasks).toContain("snapPoints={[0.92]}");
    expect(tasks).toContain('<ScrollArea className="-ms-1 -me-2.5 min-h-0 min-w-0" viewportClassName="ps-1 pe-2.5">');
    expect(tasks).toContain("ResponsiveDialogFooter");
    expect(tasks).not.toContain("overflow-y-auto sm:max-w-2xl");
    expect(tasks).not.toContain("Five fields:");
    expect(tasks).not.toContain("Naming a provider restricts");
    expect(tasks).not.toContain("The prompt is sent on its own");
    expect(tasks).toContain('<Label htmlFor="task-name">Name</Label>');
    expect(tasks).toContain('<Label htmlFor="task-prompt">Prompt</Label>');
    expect(tasks).toContain('<Label htmlFor="task-schedule">Schedule</Label>');
  });
});
