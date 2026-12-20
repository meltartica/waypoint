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
    expect(users).toContain("<EditUserDialog user={user} disabled={!canManageUsers} roleItems={roleItems} />");
    expect(users).toContain("QuotaDialog user={user} disabled={!canManageUsers}");
  })

  test("role selector moves into the edit drawer and row shows the role label", () => {
    const edit = readFileSync("apps/web/src/components/edit-user-dialog.tsx", "utf8")
    expect(users).not.toContain("assignRole");
    expect(users).not.toContain('<SelectTrigger className="w-24 shrink-0 sm:w-32" size="sm">');
    expect(users).toContain('roleItems={roleItems}');
    expect(edit).toContain("useAssignRole");
    expect(edit).toContain("<Label>Role</Label>");
    expect(edit).toContain("items={roleItems}");
    expect(edit).toContain("Pick a role");
    expect(edit).toContain("assignRole.mutateAsync({ userId: user.id, roleId })");
  })

  test("role descriptions wrap instead of being clamped", () => {
    expect(users).not.toContain("line-clamp-1")
    expect(users).toContain('<p className="text-xs text-muted-foreground">{role.description}</p>')
  })

  test("RoleDialog no longer repeats the wildcard explanation", () => {
    expect(users).not.toContain("This role holds the wildcard permission")
    expect(users).not.toContain("cannot be toggled individually")
    expect(users).toContain('<Textarea')
    expect(users).toContain('id="role-desc"')
    expect(users).toContain("rows={3}")
  })

  test("RoleDialog uses the standard responsive drawer/modal with tabs and ScrollArea", () => {
    expect(users).toContain("<ResponsiveDialog open={open} onOpenChange={onOpenChange} snapPoints={[0.92]}>")
    expect(users).toContain('<TabsList className="grid w-full shrink-0 grid-cols-2">')
    expect(users).toContain('<TabsTrigger value="general">General</TabsTrigger>')
    expect(users).toContain('<TabsTrigger value="permissions" className="gap-1.5">')
    expect(users).toContain('<ScrollArea className="-ms-1 -me-2.5 min-h-0 min-w-0 flex-1" viewportClassName="ps-1 pe-2.5">')
    expect(users).not.toContain("Start from a template, then adjust")
    expect(users).not.toContain("Lowercase, used in the API. Not shown to users.")
    expect(users).not.toContain("Templates are only a starting point")
  })
})
