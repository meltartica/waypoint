/**
 * The SKILL.md document shape, shared by the user's own skills and the skills.sh importer.
 *
 * Front matter is intentionally shallow: name and description are the only fields the index needs.
 * A YAML library would be a dependency and a parser differential for two single-line values.
 */
const MAX_SLUG = 80;

export function slugify(raw: string): string {
  const flat = raw
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, MAX_SLUG);
  return flat || "skill";
}

export function parseFrontMatter(content: string): { name?: string; description?: string } {
  const text = content.replace(/^\uFEFF/, "");
  if (!text.startsWith("---")) return {};
  const end = text.indexOf("\n---", 3);
  if (end === -1) return {};
  const block = text.slice(3, end);
  const out: { name?: string; description?: string } = {};
  for (const line of block.split(/\r?\n/)) {
    const match = /^(name|description)\s*:\s*(.*)$/i.exec(line.trim());
    if (!match) continue;
    let value = match[2].trim();
    if (
      value.length >= 2 &&
      ((value.startsWith('"') && value.endsWith('"')) ||
        (value.startsWith("'") && value.endsWith("'")))
    ) {
      value = value.slice(1, -1);
    }
    if (!value) continue;
    if (match[1].toLowerCase() === "name") out.name = value;
    else out.description = value;
  }
  return out;
}

/** The document is the source of truth when the caller did not supply a name or description. */
export function deriveSkill(content: string, name?: string, description?: string) {
  const front = parseFrontMatter(content);
  return {
    name: name ?? front.name ?? "Untitled skill",
    description: description ?? front.description ?? "",
  };
}
