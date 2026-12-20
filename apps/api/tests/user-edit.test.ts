/**
 * Member editing: admins can change name/email and replace a password without the
 * stored hash ever leaving the server or being shown in the dialog.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";

const route = readFileSync("apps/api/src/routes/user-edit.ts", "utf8");
const dialog = readFileSync("apps/web/src/components/edit-user-dialog.tsx", "utf8");
const hooks = readFileSync("apps/web/src/hooks/useApi.ts", "utf8");

describe("edit user", () => {
  test("PATCH /users/:id is permission-gated and never returns a password hash", () => {
    expect(route).toContain('userEditRoutes.patch("/:id", requirePermission("users.manage")');
    expect(route).toContain("updateUserSchema.safeParse");
    expect(route).toContain("bcrypt.hash(password, 12)");
    expect(route).not.toMatch(/select:\s*\{[^}]*passwordHash/);
    expect(route).toContain('changes.password = { from: "[redacted]", to: "[redacted]" }');
    expect(route).toContain("EMAIL_TAKEN");
    expect(route).toContain("forgetSession");
  });

  test("edit dialog has a write-only replacement password and no current-password field", () => {
    expect(dialog).toContain("New password");
    expect(dialog).toContain('autoComplete="new-password"');
    expect(dialog).toContain("Leave blank to keep the current one");
    expect(dialog).not.toContain("Existing passwords are never shown");
    expect(dialog).not.toContain("passwordHash");
    expect(dialog).not.toContain("currentPassword");
    expect(dialog).not.toContain("type=\"text\"");
    expect(hooks).toContain("export function useUpdateUser()");
    expect(hooks).toContain("api.patch(`/users/${id}`, data)");
  });
});
