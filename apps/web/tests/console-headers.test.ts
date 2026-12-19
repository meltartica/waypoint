/**
 * Console pages must not repeat the app header or bury the first card under a
 * sentence describing the page. Internal section titles (Account, Users,
 * Dashboard) stay; page-level duplicates and filler descriptions do not.
 */
import { readFileSync } from "node:fs"
import { describe, expect, test } from "bun:test"

const page = (name: string) => readFileSync(`apps/web/src/pages/${name}.tsx`, "utf8")

describe("console page headers and descriptions", () => {
  test("single-view pages do not repeat the page name or add a lede", () => {
    expect(page("Errors")).not.toContain('title="Errors"')
    expect(page("Errors")).not.toContain("Request outcomes by HTTP status for up to 30 days.")
    expect(page("Requests")).not.toContain('title="Requests"')
    expect(page("Audit")).not.toContain('title="Audit log"')
    expect(page("Audit")).not.toContain("Who changed what, through which credential.")
    expect(page("Webhooks")).not.toContain('title="Destinations"')
    expect(page("Webhooks")).not.toContain("Where Waypoint sends alerts")
    expect(page("Models")).not.toContain('title="Catalogue"')
  })

  test("section descriptions and duplicate tab headings are removed", () => {
    expect(page("Account")).not.toContain("The name and email this account signs in with.")
    expect(page("Account")).not.toContain("Used when you are not signing in with SSO.")
    expect(page("Account")).not.toContain("Require a code from an authenticator app at sign-in.")
    expect(page("Account")).not.toContain("Devices signed in to this account.")
    expect(page("Users")).not.toContain("A role is a named bundle of permissions.")
    expect(page("Personalization")).not.toContain('title="Custom instructions"')
    expect(page("Personalization")).not.toContain('title="Memory"')
    expect(page("Personalization")).not.toContain('title="Quick answers"')
    expect(page("Personalization")).not.toContain('title="Knowledge"')
    expect(page("Personalization")).not.toContain("Stored encrypted, and read only when answering you")
  })

  test("meaningful section titles stay", () => {
    expect(page("Account")).toContain('title="General"')
    expect(page("Account")).toContain('title="Password"')
    expect(page("Users")).toContain('title="Members"')
    expect(page("Users")).toContain('title="Roles"')
    expect(page("Personalization")).toContain('title="Style and tone"')
    expect(page("Dashboard")).toContain('title="Usage over time"')
    expect(page("Dashboard")).toContain('title="Request log"')
  })
})
