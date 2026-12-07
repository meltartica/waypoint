//! The skills.sh leaderboard is server-rendered HTML. Its row shape is the contract, so the parser is
//! tested without a network call: id, source, slug, rank and the installs suffix come from the anchor,
//! and the same skill appearing twice is listed once.
import { describe, expect, test } from "bun:test";
import { mapSearchResults, markInstalled, parseCatalog } from "../src/services/skill-catalog-parse";

const HTML = `
<html><body>
  <a href="/vercel-labs/skills/find-skills"><h3>find-skills</h3>1find-skillsvercel-labs/skills4.7M</a>
  <a href="/designed-by-ai/skills/design-mobile-apps"><h3>design-mobile-apps</h3>2design-mobile-appsdesigned-by-ai/skills1.8M</a>
  <a href="/vercel-labs/skills/find-skills"><h3>find-skills</h3>1find-skillsvercel-labs/skills4.7M</a>
  <a href="/topic/react"><h3>Topic</h3></a>
</body></html>
`;

describe("the skills.sh leaderboard parser", () => {
  test("reads rank, source, slug and installs from each row", () => {
    const skills = parseCatalog(HTML);
    expect(skills).toHaveLength(2);
    expect(skills[0]).toMatchObject({
      rank: 1,
      id: "vercel-labs/skills/find-skills",
      name: "find-skills",
      source: "vercel-labs/skills",
      slug: "find-skills",
      installs: "4.7M",
      url: "https://www.skills.sh/vercel-labs/skills/find-skills",
    });
    expect(skills[1]?.source).toBe("designed-by-ai/skills");
  });

  test("drops topic links and duplicate rows", () => {
    const skills = parseCatalog(HTML);
    expect(skills.map((skill) => skill.id)).toEqual([
      "vercel-labs/skills/find-skills",
      "designed-by-ai/skills/design-mobile-apps",
    ]);
  });

  test("marks a row already in the library, so Add is not offered twice", () => {
    const skills = markInstalled(parseCatalog(HTML), ["find-skills"]);
    expect(skills.map((skill) => skill.installed)).toEqual([true, false]);
  });
});

describe("the skills.sh search mapper", () => {
  test("maps the public /api/search rows used by the skills CLI", () => {
    const skills = mapSearchResults(
      {
        skills: [
          { id: "vercel-labs/agent-skills/web-design-guidelines", source: "vercel-labs/agent-skills", skillId: "web-design-guidelines", name: "web-design-guidelines", installs: 1214145 },
          { id: "designed-by-ai/skills/design-mobile-apps", source: "designed-by-ai/skills", skillId: "design-mobile-apps", name: "design-mobile-apps", installs: 1842 },
        ],
      },
      1,
    );
    expect(skills).toEqual([
      {
        rank: 1,
        id: "vercel-labs/agent-skills/web-design-guidelines",
        name: "web-design-guidelines",
        source: "vercel-labs/agent-skills",
        slug: "web-design-guidelines",
        installs: "1.2M",
        url: "https://www.skills.sh/vercel-labs/agent-skills/web-design-guidelines",
      },
    ]);
  });
});
