/**
 * Account redesign, username login/create, server avatars and unified typography.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";

const account = readFileSync("apps/web/src/pages/Account.tsx", "utf8");
const login = readFileSync("apps/web/src/components/login-form.tsx", "utf8");
const setup = readFileSync("apps/web/src/pages/Setup.tsx", "utf8");
const create = readFileSync("apps/web/src/components/create-user-dialog.tsx", "utf8");
const edit = readFileSync("apps/web/src/components/edit-user-dialog.tsx", "utf8");
const css = readFileSync("apps/web/src/index.css", "utf8");

describe("account page and username", () => {
  test("account uses full width, removes appearance, password opens in a modal and role is capitalized", () => {
    expect(account).toContain("w-full space-y-8");
    expect(account).not.toContain("max-w-3xl");
    expect(account).not.toContain('title="Appearance"');
    expect(account).not.toContain("Color scheme");
    expect(account).not.toContain("ToolbarRadioMenu");
    expect(account).toContain("<AccountPasswordDialog");
    expect(account).toContain('title="Security"');
    expect(account).not.toContain('title="Password"');
    expect(account).not.toContain('title="Two-factor authentication"');
    expect(account).not.toContain("account-current-password");
    expect(account).toContain("profile.role.charAt(0).toUpperCase() + profile.role.slice(1)");
    const passwordDialog = readFileSync("apps/web/src/components/account-password-dialog.tsx", "utf8");
    expect(passwordDialog).toContain("ResponsiveDialog");
    expect(create).toContain("overflow-x-hidden overflow-y-auto px-4 pt-3 pb-4 sm:-mx-2 sm:px-2 sm:pt-0 sm:pb-0");
    expect(readFileSync("apps/web/src/components/edit-user-dialog.tsx", "utf8")).toContain(
      "overflow-x-hidden overflow-y-auto px-4 pt-3 pb-4 sm:-mx-2 sm:px-2 sm:pt-0 sm:pb-0",
    );
    expect(passwordDialog).toContain("account-current-password");
    expect(passwordDialog).toContain("account-new-password");
    expect(passwordDialog).toContain("account-confirm-password");
  });

  test("account has reference-style sections, top-5 sessions and no old retention note", () => {
    for (const heading of ['title="General"', 'title="Security"', 'title="Sessions"', 'title="Gateway"']) {
      expect(account).toContain(heading);
    }
    expect(account).toContain("const [visibleSessionCount, setVisibleSessionCount] = useState(5)");
    expect(account).toContain("sessions.slice(0, visibleSessionCount)");
    expect(account).toContain("setVisibleSessionCount((count) => count + 5)");
    expect(account).toContain("Show more");
    expect(account).not.toContain("Signed-in devices are kept");
    expect(account).not.toContain("User ID");
    expect(account).toContain("Personal API keys");
    expect(account).toContain("username");
    expect(account).toContain("avatarCustom");
  });

  test("interactive HTML uses a ScrollArea and sidebar scrollbars stack above sticky chrome", () => {
    const interactive = readFileSync("apps/web/src/components/interactive-html.tsx", "utf8");
    const scrollArea = readFileSync("apps/web/src/components/ui/scroll-area.tsx", "utf8");
    const history = readFileSync("apps/web/src/components/chat-history.tsx", "utf8");
    expect(interactive).toContain('from "@/components/ui/scroll-area"');
    expect(interactive).toContain("<ScrollArea");
    expect(interactive).toContain("waypoint-interactive-height");
    expect(interactive).toContain("viewportStyle={{ maxHeight: \"min(60vh, 420px)\" }}");
    expect(scrollArea).toContain("z-20");
    expect(history).toContain('className="min-h-0 flex-1 pr-2"');
  });

  test("login accepts username, and setup/create/edit collect usernames", () => {
    expect(login).toContain("Email or username");
    expect(login).toContain('autoComplete="username"');
    expect(setup).toContain("Username");
    expect(setup).toContain("username: trimmedUsername");
    expect(create).toContain("new-user-username");
    expect(create).toContain("username: username.trim(),");
    expect(edit).toContain("edit-user-username");
    expect(edit).toContain("body.username = trimmedUsername");
    expect(edit).not.toContain("passwordHash");
    expect(edit).not.toContain("Existing passwords are never shown");
    expect(edit).toContain("useAssignRole");
    expect(edit).toContain("<Label>Role</Label>");
    expect(create).not.toContain("A Chat role signs in to chat and never sees the dashboard.");
  });

  test("technical text uses the same Inter family as the gateway", () => {
    expect(css).toContain("--font-mono: 'Inter Variable', sans-serif;");
    expect(css).toContain("--font-sans: 'Inter Variable', sans-serif;");
  });
});
