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

  test("all fields are visible in the editor and create lives in the footer", () => {
    expect(card).toContain("Put a user in a workspace")
    expect(card).toContain("Move an account")
    expect(card).toContain("Create workspace")
    expect(card).not.toContain("activeTenants.length > 0")
    expect(card).not.toContain("tenants.length > 0")
    // The create button is no longer rendered inside the name field row.
    const nameField = card.slice(card.indexOf("workspace-name"), card.indexOf("Put a user in a workspace"))
    expect(nameField).not.toContain("<Button")
  })

  test("workspace API surface and CRUD are wired", () => {
    expect(card).toContain('api.get("/workspaces")')
    expect(card).toContain('api.post("/workspaces"')
    expect(card).toContain("api.patch(`/workspaces/${workspace?.id}`")
    expect(card).toContain("api.delete(`/workspaces/${id}`)")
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
