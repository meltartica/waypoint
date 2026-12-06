//! A `<DropdownMenuLabel>` outside a `<DropdownMenuGroup>` throws and takes the WHOLE React root with
//! it: Base UI's `GroupLabel` calls `useMenuGroupRootContext()`, which throws "MenuGroupContext is
//! missing" (surfaced in production as "Base UI error #31"). The symptom is a page that blanks when a
//! menu is opened, which is unrecoverable from the UI.
//!
//! This is a SOURCE check, like `dropdown-item-props.test.ts`, because the failure only happens when
//! the popup actually mounts - a server render skips it, so a render test cannot see it without a DOM.
//! Protects: every label is inside a group, in every menu.
import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

/** The containers that satisfy `GroupLabel`'s context requirement. */
const GROUPING = new Set(["DropdownMenuGroup", "DropdownMenuRadioGroup"]);

function sourceFiles(dir: string, found: string[] = []): string[] {
  for (const entry of readdirSync(dir)) {
    const path = join(dir, entry);
    if (statSync(path).isDirectory()) sourceFiles(path, found);
    else if (/\.tsx$/.test(path)) found.push(path);
  }
  return found;
}

/**
 * Walk the JSX tag stack and report labels with no group above them.
 *
 * Not a JSX parser: it reads opening and closing tags of the dropdown family in file order, which is
 * enough because the invariant is about nesting, and the primitive is only ever used inside JSX.
 */
export function ungroupedLabels(source: string): number[] {
  const tag = /<(\/?)(DropdownMenu[A-Za-z]*)\b/g;
  const stack: string[] = [];
  const offenders: number[] = [];

  for (const match of source.matchAll(tag)) {
    const [, closing, name] = match;
    if (!name) continue;

    if (closing) {
      // Pop to the matching opener; a mismatched close is someone else's bug.
      const at = stack.lastIndexOf(name);
      if (at !== -1) stack.length = at;
      continue;
    }

    if (name === "DropdownMenuLabel") {
      // The label's own closing tag will pop it, so look at what encloses it.
      if (!stack.some((open) => GROUPING.has(open))) {
        offenders.push(source.slice(0, match.index).split("\n").length);
      }
    }
    stack.push(name);
  }
  return offenders;
}

describe("dropdown menu labels sit inside a group", () => {
  test("every DropdownMenuLabel has a DropdownMenuGroup (or RadioGroup) around it", () => {
    const offenders: string[] = [];
    for (const file of sourceFiles("apps/web/src")) {
      for (const line of ungroupedLabels(readFileSync(file, "utf8"))) {
        offenders.push(`${file}:${line}`);
      }
    }
    expect(offenders).toEqual([]);
  });

  test("the check itself catches the shape that broke the Models page", () => {
    // The real markup from `Models.tsx` before the fix, reduced.
    const broken = `<DropdownMenuContent>
  <DropdownMenuLabel>State</DropdownMenuLabel>
  <DropdownMenuRadioGroup value={status}><DropdownMenuRadioItem value="all">Any</DropdownMenuRadioItem></DropdownMenuRadioGroup>
</DropdownMenuContent>`;
    expect(ungroupedLabels(broken)).toEqual([2]);

    const fixed = `<DropdownMenuContent>
  <DropdownMenuGroup>
    <DropdownMenuLabel>State</DropdownMenuLabel>
    <DropdownMenuRadioGroup value={status}><DropdownMenuRadioItem value="all">Any</DropdownMenuRadioItem></DropdownMenuRadioGroup>
  </DropdownMenuGroup>
</DropdownMenuContent>`;
    expect(ungroupedLabels(fixed)).toEqual([]);
  });
});
