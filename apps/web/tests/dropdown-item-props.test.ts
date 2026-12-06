/**
 * Base UI's `DropdownMenuItem` has no `onSelect`.
 *
 * It extends a plain `div` and accepts `onClick` (plus `closeOnClick`), so an `onSelect` handler is
 * dropped without a warning and the item does nothing when clicked. That is how "Edit" stopped
 * working on an account row: the menu item was wired with `onSelect`, the menu opened, the item
 * highlighted, and no dialog ever appeared - and `tsc` had nothing to complain about.
 *
 * This guards the whole app, not one call site: no `DropdownMenuItem` may carry `onSelect`.
 */
import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

function walk(dir: string): string[] {
  return readdirSync(dir).flatMap((entry) => {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) return walk(full);
    return full.endsWith(".tsx") ? [full] : [];
  });
}

describe("menu item handlers", () => {
  test("no DropdownMenuItem uses `onSelect`", () => {
    const offenders: string[] = [];
    for (const file of walk("apps/web/src")) {
      const source = readFileSync(file, "utf8");
      // `<DropdownMenuItem ... onSelect=` anywhere inside the element's props.
      for (const match of source.matchAll(/<DropdownMenuItem\b[\s\S]{0,400}?\bonSelect=/g)) {
        offenders.push(`${file}: ${match[0].slice(0, 60).replace(/\s+/g, " ")}`);
      }
    }
    expect(offenders).toEqual([]);
  });
});
