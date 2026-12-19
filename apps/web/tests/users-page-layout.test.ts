/**
 * Users page: compact member rows, role actions on the title row, no section
 * counts, tab actions in the app header, and a draggable tab selector.
 */
import { describe, expect, test } from "bun:test"
import { readFileSync } from "node:fs"

const users = readFileSync("apps/web/src/pages/Users.tsx", "utf8")
const workspaces = readFileSync("apps/web/src/components/workspaces-card.tsx", "utf8")

describe("Users page layout", () => {
  test("section headers carry no counts or in-tab create buttons", () => {
    expect(users).toContain('<SectionHeader title="Members" />')
    expect(users).toContain('<SectionHeader title="Roles" />')
    expect(workspaces).toContain('<SectionHeader title="Workspaces" />')
    expect(users).not.toContain("meta={memberCount")
    expect(users).not.toContain("Built-in roles can be edited")
    expect(workspaces).not.toContain("meta=")
    expect(workspaces).not.toContain("actions=")
  })

  test("active tab create action renders in the page header slot", () => {
    expect(users).toContain("<PageHeaderActions>")
    expect(users).toContain("activeTab === \"roles\" ? newRoleButton : newWorkspaceButton")
    expect(users).toContain("New workspace")
    expect(users).toContain('hasPermission(myPermissions, "settings.manage")')
  })

  test("tab selector drags with pointer capture and suppresses the trailing click", () => {
    expect(users).toContain("touch-pan-y select-none")
    expect(users).toContain("onPointerDown={onTabsPointerDown}")
    expect(users).toContain("onPointerMove={onTabsPointerMove}")
    expect(users).toContain("onPointerCancel")
    expect(users).toContain("setPointerCapture")
    expect(users).toContain("releasePointerCapture")
    expect(users).toContain("onClickCapture")
  })

  test("member rows stay a single compact row and limits live in the tabs dialog", () => {
    expect(users).toContain('className="flex items-center gap-2 px-3 py-1.5 sm:gap-3"')
    expect(users).toContain("QuotaDialog user={user} disabled={!canManageUsers}")
    expect(users).not.toContain("no spend limit")
    expect(users).not.toContain("no request limit")
    expect(users).toContain('<Tabs defaultValue="spend" className="gap-4">')
    expect(users).toContain('<TabsTrigger value="spend">')
    expect(users).toContain('<TabsTrigger value="requests">')
    expect(users).toContain("<Wallet />")
    expect(users).toContain("<Gauge />")
  })

  test("member rows expose edit user next to quota and delete", () => {
    expect(users).toContain("EditUserDialog");
    expect(users).toContain("<EditUserDialog user={user} disabled={!canManageUsers} />");
    expect(users).toContain("QuotaDialog user={user} disabled={!canManageUsers}");
  })

  test("role descriptions wrap instead of being clamped", () => {
    expect(users).not.toContain("line-clamp-1")
    expect(users).toContain('<p className="text-xs text-muted-foreground">{role.description}</p>')
  })

  test("RoleDialog no longer repeats the wildcard explanation", () => {
    expect(users).not.toContain("This role holds the wildcard permission")
    expect(users).not.toContain("cannot be toggled individually")
  })
})
