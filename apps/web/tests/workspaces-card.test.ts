/**
 * Workspaces editor copy and always-visible fields, plus the Settings routing card
 * no longer showing the per-account priority list.
 */
import { describe, expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { actionLabel, targetTypeLabel } from "../src/lib/audit-labels"

const card = readFileSync("apps/web/src/components/workspaces-card.tsx", "utf8")
const routing = readFileSync("apps/web/src/components/routing-card.tsx", "utf8")
const users = readFileSync("apps/web/src/pages/Users.tsx", "utf8")

describe("workspaces editor", () => {
  test("user-facing copy says Workspace everywhere", () => {
    expect(card).toContain("<SectionHeader title=\"Workspaces\" />")
    expect(card).toContain("New workspace")
    expect(card).toContain("Edit workspace")
    expect(card).toContain("Could not load workspaces.")
    expect(card).toContain("No workspaces")
    expect(users).toContain("Workspaces")
    expect(users).not.toContain("New tenant")
    expect(users).not.toContain(">Tenants<")
    expect(card).not.toMatch(/\bTenant(s)?\b/)
  })

  test("editor keeps the requested labels, sample name and copy", () => {
    expect(card).toContain("placeholder=\"Research & Development\"")
    expect(card).not.toContain("Engineering")
    expect(card).not.toContain("Create one first")
    expect(card).toContain(">Name</Label>")
    expect(card).not.toContain(">New tenant</Label>")
  })

  test("all fields are visible and workspace scope is implicit", () => {
    expect(card).toContain("Put users in this workspace");
    expect(card).toContain("Create workspace");
    expect(card).toContain("<Checkbox");
    expect(card).toContain("accountMode === \"move\"");
    expect(card).toContain("accountMode === \"copy\"");
    expect(card).not.toContain("Put a user in a workspace");
    expect(card).not.toContain("Move an account");
    expect(card).not.toContain("Assign user");
    expect(card).not.toContain("Assign account");
    expect(card).not.toContain("assignUser");
    expect(card).not.toContain("assignAccount");
    expect(card).not.toContain("SelectTrigger");
    expect(card).not.toContain("activeTenants.length > 0");
    expect(card).not.toContain("tenants.length > 0");
    // The create button is no longer rendered inside the name field row.
    const nameField = card.slice(card.indexOf("workspace-name"), card.indexOf("Put users in this workspace"));
    expect(nameField).not.toContain("<Button");
  });

  test("workspace API surface, move/copy and membership wiring", () => {
    expect(card).toContain('api.get("/workspaces")')
    expect(card).toContain('api.post("/workspaces"')
    expect(card).toContain("api.patch(`/workspaces/${targetId}`")
    expect(card).toContain("api.delete(`/workspaces/${id}`)")
    expect(card).toContain("api.put(`/workspaces/${targetId}/users/${id}`, { workspaceId: targetId })")
    expect(card).toContain("api.put(`/workspaces/${targetId}/users/${id}`, { workspaceId: null })")
    expect(card).toContain("api.put(`/workspaces/${targetId}/accounts/${id}`, {})")
    expect(card).toContain("api.put(`/workspaces/${targetId}/accounts/${id}`, { clear: true })")
    expect(card).toContain("api.post(`/workspaces/${targetId}/accounts/${id}/copy`)")
    const route = readFileSync("apps/api/src/routes/workspaces.ts", "utf8")
    expect(route).toContain('workspaceRoutes.post("/:id/accounts/:accountId/copy", requirePermission("accounts.manage")')
    expect(route).toContain("copiedFrom: source.id")
    expect(readFileSync("apps/api/src/routes/users-list.ts", "utf8")).toContain("tenantId: u.tenantId")
    expect(readFileSync("apps/api/src/routes/accounts.ts", "utf8")).toContain("tenantId: true")
    expect(card).toContain('queryKey: ["workspaces"]')
    expect(card).toContain("export function WorkspacesSection")
    expect(card).toContain("interface WorkspaceRow")
    expect(card).toContain("interface WorkspacePayload")
  })
})

describe("workspace audit labels", () => {
  test("legacy tenant target entries render as Workspace", () => {
    expect(targetTypeLabel("tenant")).toBe("Workspace")
    expect(actionLabel("set_tenant")).toBe("Changed workspace")
  })
})

describe("Settings routing card", () => {
  test("account priority list and its explanatory copy are gone", () => {
    expect(routing).not.toContain("A number is set on the account itself")
    expect(routing).not.toContain("Account priority")
    expect(routing).not.toContain("Priority {priority}")
    expect(routing).not.toContain("data.accounts")
    expect(routing).toContain("Retries per account")
    expect(routing).toContain("Routing strategy")
  })
})
