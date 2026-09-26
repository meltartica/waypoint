import { useState } from "react"
import { AppSidebar } from "@/components/app-sidebar"
import { PageHeaderSlotProvider } from "@/components/page-header-actions"
import { ScrollArea } from "@/components/ui/scroll-area"
import { readSidebarCookie } from "@/hooks/use-local-storage"
import { Separator } from "@/components/ui/separator"
import {
  SidebarInset,
  SidebarProvider,
  SidebarTrigger,
} from "@/components/ui/sidebar"
import { Outlet, useLocation } from "react-router-dom"
import { providerLabels } from "@/pages/Providers"

const routeNames: Record<string, string> = {
  "/": "Dashboard",
  "/providers": "Providers",
  "/chat": "Chat",
  "/quota": "Quota",
  "/models": "Models",
  "/mcp": "MCP Servers",
  "/settings/keys": "API Keys",
}

function getPageName(pathname: string): string {
  if (routeNames[pathname]) return routeNames[pathname]
  const providerMatch = pathname.match(/^\/providers\/(.+)$/)
  if (providerMatch) return providerLabels[providerMatch[1]] ?? providerMatch[1]
  return "Waypoint"
}

export default function Layout() {
  const location = useLocation()
  const pageName = getPageName(location.pathname)
  // Right-hand header slot for page-owned controls; see page-header-actions.tsx.
  const [headerActions, setHeaderActions] = useState<HTMLDivElement | null>(null)

  /*
   * Restore the sidebar's open/closed state.
   *
   * `ui/sidebar.tsx` has always written a `sidebar_state` cookie on every
   * toggle, but nothing read it — so collapsing the sidebar and refreshing
   * silently expanded it again, which reads as the control being broken. A lazy
   * initialiser (not an effect) because this seeds `defaultOpen` and must be
   * settled before first paint, or the sidebar visibly jumps open then closed.
   *
   * Read once and held: `defaultOpen` is only an initial value, so re-reading on
   * every render would cost a cookie parse for nothing.
   */
  const [sidebarDefaultOpen] = useState(() => readSidebarCookie())

  return (
    <SidebarProvider
      defaultOpen={sidebarDefaultOpen}
      style={
        {
          "--sidebar-width": "calc(var(--spacing) * 72)",
          "--header-height": "calc(var(--spacing) * 12)",
        } as React.CSSProperties
      }
    >
      <AppSidebar variant="inset" />
      <SidebarInset className="h-[calc(100svh-1rem)] overflow-hidden">
        <header className="flex h-(--header-height) shrink-0 items-center gap-2 border-b transition-[width,height] ease-linear group-has-data-[collapsible=icon]/sidebar-wrapper:h-(--header-height)">
          <div className="flex w-full items-center gap-1 px-4 lg:gap-2 lg:px-6">
            <SidebarTrigger className="-ml-1" />
            <Separator
              orientation="vertical"
              className="mx-2 self-center! data-[orientation=vertical]:h-4"
            />
            <h1 className="text-base font-medium">{pageName}</h1>
            <div ref={setHeaderActions} className="ml-auto flex min-w-0 items-center gap-2" />
          </div>
        </header>
        <PageHeaderSlotProvider slot={headerActions}>
          <div className="flex flex-1 flex-col min-h-0">
            <div className="@container/main flex flex-1 flex-col gap-2 min-h-0">
              <div className="flex flex-col gap-4 md:gap-6 flex-1 min-h-0">
                <ScrollArea className="flex-1 min-h-0">
                  {/*
                    `h-full` — NOT `min-h-full`.

                    `min-height: 100%` is a FLOOR: the wrapper grows past the
                    viewport whenever its content is taller, which is what makes
                    the ordinary table/form pages scrollable. But it also means a
                    page can never learn the viewport's height — `h-full` on a
                    child resolves against an auto-height box, so a page that
                    manages its own scrolling (QuickChat) could not bound itself
                    and pushed its composer thousands of pixels down the page.

                    `h-full` gives the wrapper an exact, definite height while
                    still letting taller content overflow and scroll, so it keeps
                    working for every page AND gives `h-full` children a real
                    number to resolve against. With this, QuickChat needs no
                    viewport-chrome arithmetic at all.
                  */}
                  <div className="px-4 lg:px-6 h-full flex flex-col py-4">
                    <Outlet />
                  </div>
                </ScrollArea>
              </div>
            </div>
          </div>
        </PageHeaderSlotProvider>
      </SidebarInset>
    </SidebarProvider>
  )
}
