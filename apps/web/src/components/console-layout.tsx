import { useEffect, useState } from "react"
import { AppSidebar } from "@/components/app-sidebar"
import { AboutDialog } from "@/components/about-dialog"
import { NotificationBell } from "@/components/notification-center"
import { PageHeaderSlotProvider } from "@/components/page-header-actions"
import { PluginTheme } from "@/components/plugin-theme"
import { Button } from "@/components/ui/button"
import { ScrollArea } from "@/components/ui/scroll-area"
import { MessagesSquareIcon } from "lucide-react"
import { documentUrl } from "@/lib/origins"
import { leaveDocument } from "@/boot"
import { readSidebarCookie } from "@/hooks/use-local-storage"
import { cn } from "@/lib/utils"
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
  "/quota": "Quota",
  "/personalization": "Personalization",
  "/models": "Models",
  "/mcp": "MCP Servers",
  "/users": "Users",
  "/webhooks": "Webhooks",
  "/audit": "Audit log",
  "/settings": "Settings",
  "/settings/keys": "API Keys",
  "/account": "Account",
}

/**
 * Routes whose own root is a bounded flex column that scrolls INTERNALLY.
 *
 * They need an exactly-sized wrapper to resolve `h-full` against — see the note
 * on the page wrapper below, where the difference between a floor and a definite
 * height is spelled out. Every console page today wants the default (grow past
 * the viewport and let the ScrollArea do the scrolling), so this set is empty:
 * `/` was its only member and it now has a shell of its own, where the
 * bounded height is hard-coded. Add a route here only when a page genuinely
 * owns its own scrolling.
 */
const BOUNDED_ROUTES = new Set<string>()

/*
 * Every route in this layout is a console page, so the name comes from the map
 * and the only dynamic shape left is a provider detail page.
 */
function getPageName(pathname: string): string {
  if (routeNames[pathname]) return routeNames[pathname]
  const providerMatch = pathname.match(/^\/providers\/(.+)$/)
  if (providerMatch) return providerLabels[providerMatch[1]] ?? providerMatch[1]
  return "Waypoint"
}

/*
 * The console: the one layout every management page shares.
 *
 * It was called `Layout` when the console WAS the app. `/` left for its own
 * top-level route with its own sidebar, so this is no longer the shell of the
 * whole app — it is the shell of the console specifically, and the name now says
 * which area it belongs to. Everything about the chrome is unchanged: the app
 * sidebar, the header with the page name and the notification bell, the
 * page-owned header slot, and the scroll wrapper whose `min-h-full`/`h-full`
 * distinction is explained where it matters below.
 */
export default function ConsoleLayout() {
  const location = useLocation()
  /*
   * Trailing slashes matter to a `Set` lookup but not to the router: `/`
   * resolves to the same route as `/` and the route still matches, yet the
   * raw `pathname` differs. Normalizing once here means a hand-typed trailing
   * slash cannot quietly cost Chat its bounded height.
   */
  const pathname = location.pathname.replace(/\/+$/, "") || "/"
  const pageName = getPageName(pathname)

  /*
   * Per-route browser title, "<page> - Waypoint".
   *
   * The tab is how you tell which of several open dashboard tabs you are looking
   * at, and a single static title ("Waypoint - LLM Gateway") made them all read
   * alike. `getPageName`'s fallback is the product name itself, so an unlisted
   * route would otherwise render "Waypoint - Waypoint"; that case collapses to
   * just the product name.
   */
  useEffect(() => {
    document.title = pageName === "Waypoint" ? "Waypoint" : `${pageName} - Waypoint`
  }, [pageName])
  // Right-hand header slot for page-owned controls; see page-header-actions.tsx.
  const [headerActions, setHeaderActions] = useState<HTMLDivElement | null>(null)
  /*
   * About lives HERE, not in the sidebar.
   *
   * On a phone the sidebar is a sheet that unmounts when it closes, so a dialog
   * rendered inside it dies with the sheet - and closing the sheet is exactly what
   * opening About has to do, to reveal the page behind it. Owning the state above
   * both makes the dialog outlive its trigger.
   */
  const [aboutOpen, setAboutOpen] = useState(false)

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
      <PluginTheme />
      <AppSidebar variant="inset" onOpenAbout={() => setAboutOpen(true)} />
      <SidebarInset className="h-[calc(100svh-1rem)] overflow-hidden">
        <header className="flex h-(--header-height) shrink-0 items-center gap-2 overflow-hidden border-b transition-[width,height] ease-linear group-has-data-[collapsible=icon]/sidebar-wrapper:h-(--header-height)">
          {/*
            The page name shrinks and truncates; the controls on the right yield
            only down to their own floor. A page with wide header controls (the
            range selector on the Dashboard, search plus a provider filter on
            Models) can want more room than a phone has, and `min-w-0` on both
            sides only decides who LOSES the argument. Without truncation here the
            controls won by pushing the row past the header and the page name was
            the thing that fell off screen (Models measured an `h1` 0px wide).
          */}
          <div className="flex w-full min-w-0 items-center gap-1 px-4 lg:gap-2 lg:px-6">
            <SidebarTrigger className="-ml-1 shrink-0" />
            <Separator
              orientation="vertical"
              className="mx-2 self-center! data-[orientation=vertical]:h-4"
            />
            <h1 className="min-w-0 truncate text-base font-medium">{pageName}</h1>
            {/*
              App-level controls sit with the page's own, to the left of the
              bell, so the far right of the header is always the same thing. The
              slot shrinks (the page name beside it is the only other thing that
              yields) but never below its content's floor; the bell is fixed.
              `overflow-hidden` on the header is the backstop that keeps a page
              from ever painting outside the window.
            */}
            <div className="ms-auto flex min-w-0 items-center gap-2">
              <div ref={setHeaderActions} className="flex min-w-0 items-center gap-2 *:min-w-0" />
              <Button
                variant="outline"
                size="sm"
                className="hidden gap-1.5 sm:inline-flex"
                onClick={() => leaveDocument(documentUrl("chat", "/"))}
              >
                <MessagesSquareIcon className="size-3.5" />
                Chat
              </Button>
              <NotificationBell />
            </div>
          </div>
        </header>
        <PageHeaderSlotProvider slot={headerActions}>
          <div className="flex flex-1 flex-col min-h-0">
            <div className="@container/main flex flex-1 flex-col gap-2 min-h-0">
              <div className="flex flex-col gap-4 md:gap-6 flex-1 min-h-0">
                <ScrollArea className="flex-1 min-h-0">
                  {/*
                    A FLOOR for most pages, a DEFINITE HEIGHT for the ones that
                    scroll internally. The difference is load-bearing, not style.

                    The chain down to here is definite: the ScrollArea's Root is
                    `flex-1 min-h-0` inside a `h-[calc(100svh-1rem)]` shell, and
                    its Viewport is `size-full`.

                    `min-h-full` is a floor, not a cap. It lets a long page grow
                    past the viewport and scroll, and keeps this element's `pb-4`
                    trailing the real content — which is what every table and form
                    page needs. `h-full` was tried here and broke exactly that: the
                    wrapper stayed at viewport height while its content overflowed,
                    so `pb-4` sat above the overflow and every long page looked cut
                    off (the wrapper's padding stayed at 736px while the page ran
                    to 1151px). Measured across Users, Quota and Models.

                    But a floor does NOT give descendants a definite height, and
                    that is the trap: `height: 100%` against an `auto`-height box
                    computes to `auto`. So a page that manages its OWN scrolling
                    cannot bound itself — its `h-full` collapses to content height.
                    Measured in this app: a `h-full` child under this wrapper came
                    out at the content's 2000px instead of the viewport's 600px.

                    That silently un-bounded Chat. Its pane scrollers stopped
                    scrolling, the PAGE scrolled instead, the composer drifted with
                    it, and the history's sticky group headers had no scroll
                    container to stick to. Hence BOUNDED_ROUTES: pages that own
                    their scrolling get an exact height here, everything else keeps
                    the floor.

                    Do NOT reintroduce viewport arithmetic (`calc(100dvh - Npx)`)
                    to solve this. It was tried: every version was off by the
                    shell's exact chrome (48px header + 32px wrapper padding), and
                    being 8-16px wrong puts a scrollbar back on the page.
                  */}
                  <div
                    className={cn(
                      "flex flex-col px-4 lg:px-6 pt-4 pb-4",
                      BOUNDED_ROUTES.has(pathname) ? "h-full" : "min-h-full",
                    )}
                  >
                    <Outlet />
                  </div>
                </ScrollArea>
              </div>
            </div>
          </div>
        </PageHeaderSlotProvider>
      </SidebarInset>
      <AboutDialog open={aboutOpen} onOpenChange={setAboutOpen} />
    </SidebarProvider>
  )
}
