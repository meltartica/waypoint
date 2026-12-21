/**
 * Pages with search and filters share the Audit search toolbar, and page loading
 * states use the shared card/list skeletons instead of one-off placeholder strips.
 */
import { readFileSync } from "node:fs"
import { describe, expect, test } from "bun:test"

const read = (path: string) => readFileSync(`apps/web/src/${path}`, "utf8")

describe("standard search toolbar", () => {
  test("every search-and-filter page uses the shared toolbar", () => {
    const pages = [
      "pages/Providers.tsx",
      "pages/Models.tsx",
      "pages/Requests.tsx",
      "pages/Audit.tsx",
      "pages/Archive.tsx",
    ]
    for (const path of pages) {
      const source = read(path)
      expect(source).toContain('from "@/components/search-toolbar"')
      expect(source).toContain("<SearchToolbar")
      expect(source).not.toContain('from "@/components/ui/input"')
    }
  })

  test("toolbar keeps the audit layout and mobile expansion", () => {
    const toolbar = read("components/search-toolbar.tsx")
    expect(toolbar).toContain('placeholder={isMobile ? "Search" : placeholder}')
    expect(toolbar).toContain("min-w-[5.25rem] flex-1")
    expect(toolbar).toContain('expanded && "max-sm:hidden"')
    expect(toolbar).toContain("aria-label=\"Clear search\"")
    const range = read("components/toolbar-radio-menu.tsx")
    expect(range).toContain("DropdownMenuRadioGroup")
    expect(range).toContain("<CalendarDays")
  })

  test("search pages use the dropdown date filter and view filters", () => {
    expect(read("pages/Requests.tsx")).toContain("<DateRangeMenu")
    expect(read("pages/Providers.tsx")).toContain("SlidersHorizontal")
    expect(read("pages/Providers.tsx")).toContain("Clear filters")
    expect(read("pages/Requests.tsx")).not.toContain("RangeSelector")
  })
})

describe("standard loading skeletons", () => {
  const expectations: Record<string, string[]> = {
    "pages/Audit.tsx": ["AuditSkeleton"],
    "pages/Requests.tsx": ["RequestsSkeleton"],
    "pages/Errors.tsx": ["ErrorsSkeleton"],
    "pages/Users.tsx": ["MemberRowsSkeleton", "RoleRowsSkeleton"],
    "pages/Webhooks.tsx": ["WebhooksSkeleton"],
    "pages/Mcp.tsx": ["McpCardsSkeleton"],
    "pages/Providers.tsx": ["ProvidersListSkeleton"],
    "pages/ProviderDetail.tsx": ["ProviderDetailSkeleton"],
    "pages/Quota.tsx": ["QuotaCardsSkeleton"],
    "pages/Settings.tsx": ["SettingsSkeleton"],
    "pages/GatewayKeys.tsx": ["GatewayKeyCardsSkeleton"],
    "pages/Models.tsx": ["ModelsSkeleton"],
    "pages/Archive.tsx": ["ArchiveSkeleton"],
    "pages/Personalization.tsx": ["PersonalizationSkeleton"],
    "components/aliases-section.tsx": ["ListSkeleton"],
    "components/workspaces-card.tsx": ["ListSkeleton"],
    "components/budgets-section.tsx": ["StackedCardsSkeleton"],
    "components/mcp-tools-sheet.tsx": ["StackedCardsSkeleton"],
    "components/usage-over-time.tsx": ["ChartSkeleton"],
    "components/recent-request-rows.tsx": ["RecentRequestsSkeleton"],
    "components/usage-by-model-cards.tsx": ["UsageRankSkeleton"],
    "components/usage-by-user-cards.tsx": ["UsageRankSkeleton"],
  }

  test("console surfaces use their own page skeleton components", () => {
    const pageComponents = Object.entries(expectations).filter(([path]) => path.startsWith("pages/"))
    for (const [path, components] of pageComponents) {
      const source = read(path)
      expect(source).toContain('from "@/components/page-skeletons"')
      for (const component of components) expect(source).toContain(`<${component}`)
    }
    const shared = Object.entries(expectations).filter(([path]) => path.startsWith("components/"))
    for (const [path, components] of shared) {
      const source = read(path)
      expect(source).toMatch(
        /from "@\/components\/(page-skeletons|loading-skeletons)"/,
      )
      for (const component of components) expect(source).toContain(`<${component}`)
    }
  })

  test("old loose placeholder strips are gone", () => {
    for (const path of [
      "pages/Audit.tsx",
      "pages/Requests.tsx",
      "pages/Users.tsx",
      "pages/Webhooks.tsx",
      "pages/ProviderDetail.tsx",
      "components/aliases-section.tsx",
      "components/workspaces-card.tsx",
    ]) {
      expect(read(path)).not.toContain('className="h-16 w-full"')
      expect(read(path)).not.toContain('className="h-14 w-full"')
      expect(read(path)).not.toContain('className="h-11 w-full"')
    }
  })
})
