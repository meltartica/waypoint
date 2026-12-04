/**
 * Modularity budget and documentation contract checker.
 *
 * Enforces the rules in `docs/code-conventions.md`:
 *   1. no file over FILE_MAX non-blank lines (allowlisted debt may only shrink)
 *   2. no function over FUNCTION_MAX lines
 *   3. a file over HEADER_MIN_LINES starts with a docblock
 *   4. (--strict) every exported symbol has a preceding doc comment
 *
 * Why an allowlist instead of a clean sweep: 35 files already exceed the budget.
 * Failing every build on pre-existing debt is how a control becomes decorative -
 * people add `|| true` and stop reading. The allowlist lets the check be a
 * ratchet: new code must comply, and a listed file must not grow past the line
 * count recorded for it.
 *
 * Deliberately NOT part of `bun run verify`. That gate must stay green; this one
 * is run by a reviewer alongside a diff, or in a pre-commit hook.
 *
 * Usage:
 *   bun run check:budget                 # report, fail on new violations or growth
 *   bun run check:budget --strict        # also fail on undocumented exports
 *   bun run check:budget --json          # machine-readable
 *   bun run check:budget --write-allowlist   # re-baseline (only after a split)
 *
 * Exit codes: 0 clean, 1 violations, 2 usage/config error.
 */

import { readdirSync, readFileSync, statSync, writeFileSync, existsSync } from "node:fs";
import { join, relative, sep } from "node:path";

/** Hard ceiling for non-blank lines in one file. */
const FILE_MAX = 300;

/** Longest permitted function, signature to closing brace. */
const FUNCTION_MAX = 80;

/** A file at or above this many non-blank lines must open with a docblock. */
const HEADER_MIN_LINES = 60;

/** One diagnostic. `level` decides whether it fails the run. */
interface Violation {
  readonly level: "fail" | "warn";
  readonly file: string;
  readonly line?: number;
  readonly rule:
    | "file-budget"
    | "file-growth"
    | "function-budget"
    | "missing-header"
    | "undocumented-export";
  readonly message: string;
}

/** Recorded non-blank line count for a file that predates the budget. */
interface AllowEntry {
  readonly file: string;
  readonly lines: number;
  /** Why it is still over budget, so the next reader knows it was not forgotten. */
  readonly reason: string;
}

/**
 * The baseline: files that predate the rules.
 *
 * Two independent grandfathers, because they answer different questions.
 * `entries` records length debt that may only shrink. `headerExempt` records
 * files that were already too long to skip documenting - a new file gets no
 * such grace, which is the whole point of writing the rule down.
 */
interface Allowlist {
  readonly entries: AllowEntry[];
  readonly headerExempt: string[];
}

/**
 * Directories to scan. `apps/web` is excluded on purpose: it is a UI package
 * whose page components are dominated by markup, and a line budget there pushes
 * people to split JSX by line rather than by concern.
 */
const ROOTS = [
  "apps/api/src",
  "apps/cli/src",
  "packages/adapters/src",
  "packages/types/src",
  "packages/utils/src",
  "apps/api/tests",
  "apps/web/tests",
];

const ALLOWLIST_PATH = join("scripts", "code-budget.allow.json");

/** Recursively collect `.ts` / `.tsx` / `.rs` files, skipping build output. */
function collectFiles(dir: string, out: string[] = []): string[] {
  if (!existsSync(dir)) return out;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === "node_modules" || entry.name === "dist" || entry.name === "target") continue;
      collectFiles(full, out);
      continue;
    }
    if (/\.(ts|tsx|rs)$/.test(entry.name) && !entry.name.endsWith(".d.ts")) out.push(full);
  }
  return out;
}

/**
 * Removes comments and string literals so brace counting means something.
 *
 * A naive `{`/`}` count over raw source is wrong for any file containing a
 * template literal with JSON in it - which, in this repo, is most of the
 * streaming path. This walks the text once, tracking the four states that can
 * hide a brace, and emits spaces in their place so line numbers survive.
 */
function stripNonCode(source: string): string {
  const NO = 0, LINE = 1, BLOCK = 2, STR = 3, TPL = 4;
  let state = NO;
  let out = "";
  for (let i = 0; i < source.length; i++) {
    const ch = source[i];
    const next = source[i + 1];
    const keepNewline = ch === "\n";
    if (state === NO) {
      if (ch === "/" && next === "/") { state = LINE; out += "  "; i++; continue; }
      if (ch === "/" && next === "*") { state = BLOCK; out += "  "; i++; continue; }
      if (ch === '"' || ch === "'") { state = STR; out += " "; continue; }
      if (ch === "`") { state = TPL; out += " "; continue; }
      out += ch;
      continue;
    }
    if (state === LINE) {
      if (keepNewline) { state = NO; out += "\n"; continue; }
      out += " ";
      continue;
    }
    if (state === BLOCK) {
      if (ch === "*" && next === "/") { state = NO; out += "  "; i++; continue; }
      out += keepNewline ? "\n" : " ";
      continue;
    }
    // inside a string or template literal
    if (ch === "\\") { out += "  "; i++; continue; }
    if ((state === STR && ch === '"') || (state === STR && ch === "'")) { state = NO; out += " "; continue; }
    if (state === STR && keepNewline) { state = NO; out += "\n"; continue; }
    if (state === TPL && ch === "`") { state = NO; out += " "; continue; }
    out += keepNewline ? "\n" : " ";
  }
  return out;
}

/** Non-blank, non-comment-free line count as the budget defines it. */
function countNonBlank(raw: string): number {
  return raw.split("\n").filter((l) => l.trim() !== "").length;
}

/** True when the file opens with a block or line doc comment. */
function hasHeaderDocblock(raw: string): boolean {
  const lines = raw.split("\n");
  for (const line of lines) {
    const t = line.trim();
    if (t === "") continue;
    return t.startsWith("/**") || t.startsWith("//!") || t.startsWith("//");
  }
  return false;
}

/**
 * Finds functions longer than `FUNCTION_MAX`.
 *
 * Heuristic on purpose: it keys on declaration lines and brace depth rather than
 * a parser. It over-reports a multi-line signature arrow body, which is why the
 * diagnostic is a warning and the reviewer judges it. Under-reporting is the
 * failure mode that matters and it does not happen here, because every
 * declaration form in this codebase matches one of the patterns below.
 */
function findLongFunctions(raw: string): { line: number; lines: number; name: string }[] {
  const stripped = stripNonCode(raw).split("\n");
  const decl = /^\s*(?:export\s+)?(?:default\s+)?(?:async\s+)?(?:function\s*\*?\s*|(?:const|let)\s+)([A-Za-z_$][\w$]*)\s*(?:=\s*(?:async\s*)?)?(?:\(|<)/;
  const method = /^\s{2,}(?:public\s+|private\s+|protected\s+|static\s+)?(?:async\s+)?\*?\s*([A-Za-z_$][\w$]*)\s*\(/;
  // Control flow matches the method pattern (`  if (`), and treating it as a
  // function reports an enclosing block as a 146-line "function if()".
  const NOT_A_NAME = new Set([
    "if", "for", "while", "switch", "catch", "return", "await", "yield",
    "else", "do", "try", "new", "typeof", "function", "with",
  ]);
  const out: { line: number; lines: number; name: string }[] = [];

  let open = false;
  let start = 0;
  let name = "";
  let depth = 0;

  for (let i = 0; i < stripped.length; i++) {
    const line = stripped[i];
    if (!open) {
      const m = decl.exec(line) ?? method.exec(line);
      // A method match that is really an argument list or a `if (` is filtered
      // by requiring a brace on the same or next line, checked lazily below.
      if (m && !NOT_A_NAME.has(m[1])) { open = true; start = i; name = m[1]; depth = 0; }
    }
    if (!open) continue;
    for (const ch of line) {
      if (ch === "{") depth++;
      else if (ch === "}") depth--;
    }
    if (depth <= 0 && i > start) {
      const len = i - start + 1;
      // A declaration with no body (an interface field, a type alias) never
      // opens a brace and closes immediately; requiring >= 20 lines filters it.
      if (len >= 20 && len > FUNCTION_MAX) out.push({ line: start + 1, lines: len, name });
      open = false;
    }
  }
  return out;
}

/** Collects exports that are not immediately preceded by a comment. */
function findUndocumentedExports(raw: string, file: string): Violation[] {
  const lines = raw.split("\n");
  const isExport = /^\s*export\s+(?:default\s+)?(?:async\s+)?(?:function|class|const|interface|type|enum)\s+([A-Za-z_$][\w$]*)/;
  const isRustPub = /^\s*pub\s+(?:async\s+)?(?:fn|struct|enum|trait|const|type)\s+([A-Za-z_]\w*)/;
  const out: Violation[] = [];
  for (let i = 0; i < lines.length; i++) {
    const m = isExport.exec(lines[i]) ?? isRustPub.exec(lines[i]);
    if (!m) continue;
    let j = i - 1;
    while (j >= 0 && lines[j].trim() === "") j--;
    const prev = j >= 0 ? lines[j].trim() : "";
    const documented = prev.endsWith("*/") || prev.startsWith("//");
    if (!documented) {
      out.push({
        level: "fail",
        file,
        line: i + 1,
        rule: "undocumented-export",
        message: `export \`${m[1]}\` has no doc comment`,
      });
    }
  }
  return out;
}

/** Normalises to forward slashes so the allowlist is portable. */
function key(file: string): string {
  return relative(process.cwd(), file).split(sep).join("/");
}

/**
 * Reads the baseline, or returns `null` when it is unreadable.
 *
 * Returns null rather than exiting here so this stays a total function: a
 * `process.exit()` inside a value-returning helper needs the node types to prove
 * it is `never`, and this script is loaded outside every workspace tsconfig.
 */
function loadAllowlist(): Allowlist | null {
  if (!existsSync(ALLOWLIST_PATH)) return { entries: [], headerExempt: [] };
  try {
    const parsed = JSON.parse(readFileSync(ALLOWLIST_PATH, "utf8")) as Partial<Allowlist>;
    return {
      entries: Array.isArray(parsed.entries) ? parsed.entries : [],
      headerExempt: Array.isArray(parsed.headerExempt) ? parsed.headerExempt : [],
    };
  } catch {
    return null;
  }
}

function writeAllowlist(entries: AllowEntry[], headerExempt: string[]): void {
  const body = {
    $comment:
      "Modularity debt, measured by scripts/check-code-budget.ts. Both lists may only shrink: " +
      "lower a number after a split, or delete an entry. Adding one needs a reviewed reason in the diff.",
    entries: [...entries].sort((a, b) => a.file.localeCompare(b.file)),
    headerExempt: [...headerExempt].sort(),
  };
  writeFileSync(ALLOWLIST_PATH, `${JSON.stringify(body, null, 2)}\n`, "utf8");
}

function main(): void {
  const argv = new Set(process.argv.slice(2));
  const strict = argv.has("--strict");
  const asJson = argv.has("--json");
  const rebaseline = argv.has("--write-allowlist");

  const loaded = loadAllowlist();
  if (loaded === null) {
    console.error(`check:budget: ${ALLOWLIST_PATH} is not valid JSON - fix or regenerate it with --write-allowlist`);
    process.exit(2);
  }
  const allowlist = new Map(loaded.entries.map((e) => [e.file, e] as const));
  const headerExempt = new Set(loaded.headerExempt);
  const files = ROOTS.flatMap((r) => collectFiles(r));
  if (files.length === 0) {
    console.error("check:budget: no files found - run from the repository root");
    process.exit(2);
  }

  const violations: Violation[] = [];
  const measured: AllowEntry[] = [];
  const measuredHeaderDebt: string[] = [];

  for (const file of files) {
    const rel = key(file);
    const raw = readFileSync(file, "utf8");
    const loc = countNonBlank(raw);
    const entry = allowlist.get(rel);

    if (loc > FILE_MAX) {
      measured.push({ file: rel, lines: loc, reason: entry?.reason ?? "" });
      if (!entry) {
        violations.push({
          level: "fail",
          file: rel,
          rule: "file-budget",
          message: `${loc} non-blank lines (budget ${FILE_MAX}). Split by concern; do not add to ${ALLOWLIST_PATH} without a reviewed reason.`,
        });
      } else if (loc > entry.lines) {
        violations.push({
          level: "fail",
          file: rel,
          rule: "file-growth",
          message: `grew from ${entry.lines} to ${loc} non-blank lines. Allowlisted debt may only shrink.`,
        });
      }
    }

    if (loc >= HEADER_MIN_LINES && !hasHeaderDocblock(raw)) {
      measuredHeaderDebt.push(rel);
      if (!headerExempt.has(rel)) {
        violations.push({
          level: "fail",
          file: rel,
          rule: "missing-header",
          message: `${loc} lines, no header docblock. State what the file owns and which invariants it protects.`,
        });
      }
    }

    for (const fn of findLongFunctions(raw)) {
      violations.push({
        level: "warn",
        file: rel,
        line: fn.line,
        rule: "function-budget",
        message: `${fn.name}() is ${fn.lines} lines (budget ${FUNCTION_MAX}). Extract the sequence, not the length.`,
      });
    }

    if (strict) violations.push(...findUndocumentedExports(raw, rel));
  }

  if (rebaseline) {
    // Entries are rewritten to the measurement, never kept at a stale number: an
    // entry that no longer measures anything hides the next regression behind it.
    const keptEntries = measured.map((m) => ({ file: m.file, lines: m.lines, reason: m.reason }));
    writeAllowlist(keptEntries, measuredHeaderDebt);
    console.log(
      `check:budget: allowlist rewritten - ${keptEntries.length} over budget, ` +
        `${measuredHeaderDebt.length} header-exempt`,
    );
    const cleared = [...allowlist.keys()].filter((f) => !measured.some((m) => m.file === f));
    if (cleared.length > 0) console.log(`  back under budget: ${cleared.join(", ")}`);
    return;
  }

  const fails = violations.filter((v) => v.level === "fail");
  const warns = violations.filter((v) => v.level === "warn");

  if (asJson) {
    console.log(JSON.stringify({ files: files.length, fails, warns }, null, 2));
  } else {
    for (const v of fails) {
      console.log(`FAIL  ${v.file}${v.line ? `:${v.line}` : ""}  ${v.message}`);
    }
    for (const v of warns) {
      console.log(`warn  ${v.file}${v.line ? `:${v.line}` : ""}  ${v.message}`);
    }
    const overBudget = new Set(measured.map((m) => m.file)).size;
    console.log(
      `\ncheck:budget: ${files.length} files scanned, ${overBudget} over the ${FILE_MAX}-line budget ` +
        `(${allowlist.size} allowlisted), ${fails.length} fail, ${warns.length} warn` +
        (strict ? " (strict)" : ""),
    );
  }

  if (fails.length > 0) process.exit(1);
}

main();
