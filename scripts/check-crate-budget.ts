//! The Rust half of the budget gate: three rules, checked over `crates/`.
//!
//! `check-code-budget.ts` guards the TypeScript workspaces, but the Rust port enforces
//! rules it cannot see: **300 non-blank lines per file**, a **`//!` header on every file**
//! and **80 non-blank lines per function**. All three were kept true by hand while the port
//! was being written, which is exactly the kind of invariant this repository has learned not
//! to trust to discipline — a rule with no checker is a rule nobody can violate loudly.
//! `AGENTS.md`'s "a control with no reader" is the same failure mode one level up.
//!
//! Why the function rule is here even though `clippy::too_many_lines` exists: they disagree.
//! Clippy warns at **100**, `docs/rust-porting-guide.md` §8 says **80**, and on the day this
//! rule was added the workspace had four functions in the 100–160 range and no gate that
//! noticed. A gate whose threshold is looser than the documented rule reports a pass that
//! does not mean what the document says.
//!
//! Two honest limits. The function measurement is a brace counter, not a parser: braces
//! inside string and char literals are scrubbed before counting, line comments are ignored
//! and block comments are skipped whole, which is enough for rustfmt'd code and is wrong for
//! a function that hides an unbalanced brace in a macro body. And a function is measured to
//! the line where its braces balance, so a trailing `}` on the line after the body counts.
//!
//! Deliberately *not* checked: **`///` on public items.** `missing_docs = "deny"` in the
//! workspace lints makes it a build error, so a second check would only restate the compiler.
//!
//! Usage: `bun run check:crates`, or `bun run check:crates --json`.

import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";

// Resolved from the working directory, like `check-code-budget.ts`: `import.meta.dir` is a Bun
// extension the shared `scripts/tsconfig.json` does not know about, and this file must typecheck.
const ROOT = process.cwd();
const CRATES = join(ROOT, "crates");
const MAX_LINES = 300;
const MAX_FN_LINES = 80;
const HEADER = /^\s*\/\/[!/]/;
/** `[modifiers] fn name`, capturing the indentation that decides where the body ends. */
const FN_START = /^(\s*)(?:pub(?:\([^)]*\))?\s+)?(?:default\s+)?(?:const\s+)?(?:async\s+)?(?:unsafe\s+)?(?:extern\s+"[^"]*"\s+)?fn\s+(\w+)/;

interface Finding {
  file: string;
  rule: "budget" | "header" | "function";
  detail: string;
}

interface FunctionLength {
  name: string;
  line: number;
  lines: number;
}

function walk(dir: string, found: string[] = []): string[] {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === "target" || entry.name === "node_modules") continue;
    const path = join(dir, entry.name);
    if (entry.isDirectory()) walk(path, found);
    else if (entry.name.endsWith(".rs")) found.push(path);
  }
  return found;
}

/** Strip what would confuse a brace counter: string and char literals, then line comments. */
function scrub(line: string): string {
  return line
    .replace(/"(?:[^"\\]|\\.)*"/g, '""')
    .replace(/'(?:[^'\\]|\\.)'/g, "''")
    .replace(/\/\/.*$/, "");
}

/**
 * Every function longer than the budget, measured in non-blank lines from its signature to
 * the line where its braces balance.
 */
function longFunctions(lines: string[]): FunctionLength[] {
  const found: FunctionLength[] = [];
  let inBlockComment = false;
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index] ?? "";
    if (inBlockComment) {
      if (line.includes("*/")) inBlockComment = false;
      continue;
    }
    if (line.trimStart().startsWith("/*")) {
      inBlockComment = !line.includes("*/");
      continue;
    }
    const start = FN_START.exec(line);
    if (start === null) continue;
    const indent = (start[1] ?? "").length;
    const name = start[2] ?? "?";
    let depth = 0;
    let opened = false;
    let end = index;
    for (let cursor = index; cursor < lines.length; cursor += 1) {
      const body = scrub(lines[cursor] ?? "");
      for (const character of body) {
        if (character === "{") {
          depth += 1;
          opened = true;
        } else if (character === "}") {
          depth -= 1;
        }
      }
      if (opened && depth <= 0) {
        end = cursor;
        break;
      }
      // A signature with no body at all (a trait declaration) ends at its `;`.
      if (!opened && body.trimEnd().endsWith(";")) {
        end = cursor;
        break;
      }
    }
    const body = lines.slice(index, end + 1).filter((each) => each.trim() !== "").length;
    if (body > MAX_FN_LINES) found.push({ name, line: index + 1, lines: body });
    index = end;
  }
  return found;
}

/** Non-blank lines, which is what the budget counts: a rule about code, not about air. */
function measure(text: string): { lines: number; header: boolean; long: FunctionLength[] } {
  const all = text.split(/\r?\n/);
  const nonBlank = all.filter((line) => line.trim() !== "");
  return {
    lines: nonBlank.length,
    header: HEADER.test(nonBlank[0] ?? ""),
    long: longFunctions(all),
  };
}

const files = walk(CRATES);
const findings: Finding[] = [];
const perCrate = new Map<string, number>();

for (const file of files) {
  const shown = relative(ROOT, file).replaceAll("\\", "/");
  const crate = shown.split("/")[1] ?? "?";
  const { lines, header, long } = measure(readFileSync(file, "utf8"));
  perCrate.set(crate, (perCrate.get(crate) ?? 0) + lines);
  if (lines > MAX_LINES) {
    findings.push({ file: shown, rule: "budget", detail: `${lines} non-blank lines, cap ${MAX_LINES}` });
  }
  if (!header) {
    findings.push({ file: shown, rule: "header", detail: "the first non-blank line is not a //! module doc" });
  }
  for (const fn of long) {
    findings.push({
      file: shown,
      rule: "function",
      detail: `${fn.name} at :${fn.line} is ${fn.lines} non-blank lines, cap ${MAX_FN_LINES}`,
    });
  }
}

const summary = [...perCrate.entries()].sort(([a], [b]) => a.localeCompare(b));
const total = summary.reduce((sum, [, lines]) => sum + lines, 0);

if (process.argv.includes("--json")) {
  console.log(JSON.stringify({ files: files.length, lines: total, findings }, null, 2));
} else {
  for (const [crate, lines] of summary) {
    console.log(`  ${crate.padEnd(14)} ${String(lines).padStart(7)}`);
  }
  console.log(`\n${files.length} files, ${total} non-blank lines in ${summary.length} crates`);
  for (const finding of findings) {
    console.log(`  FAIL ${finding.rule.padEnd(8)} ${finding.file} — ${finding.detail}`);
  }
  const failed = findings.length;
  console.log(failed === 0 ? "0 failures" : `${failed} failures`);
}

process.exit(findings.length === 0 ? 0 : 1);
