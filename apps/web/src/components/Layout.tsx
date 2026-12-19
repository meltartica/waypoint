import { useEffect, useState } from "react"
import { NotificationBell } from "@/components/notification-center"
import { ArrowLeftIcon } from "lucide-react"
import { Button } from "@/components/ui/button"
import { PageHeaderSlotProvider } from "@/components/page-header-actions"
import { PluginTheme } from "@/components/plugin-theme"
import { ScrollArea } from "@/components/ui/scroll-area"
import { ChatSidebar } from "@/components/chat-sidebar"
import { SettingsSidebar } from "@/components/settings-sidebar"
import { useIsMobile } from "@/hooks/use-mobile"
import { readSidebarCookie } from "@/hooks/use-local-storage"
import { Separator } from "@/components/ui/separator"
import {
  SidebarInset,
  SidebarProvider,
  SidebarTrigger,
} from "@/components/ui/sidebar"
import { Outlet, useLocation, useNavigate } from "react-router-dom"

const routeNames: Record<string, string> = {
  "/": "Chat",
  "/archive": "Archived",
  "/tasks": "Scheduled tasks",
  "/skills": "Skills",
  "/plugins": "Plugins",
}

/*
 * Only Chat lives under this layout, so the name is a lookup plus a fallback for
 * `/<something>` that does not exist yet.
 */
function getPageName(pathname: string): string {
  /*
   * One name per SETTING, not "Settings" for all five.
   *
   * The header is the only place that says which page you are on, and "Settings" told you
   * nothing you did not already know from the column on the left - every section read as
   * the same page.
   */
  const settingNames: Record<string, string> = {
    "/settings/instructions": "Instructions",
    "/settings/memory": "Memory",
    "/settings/quick-answers": "Quick answers",
    "/settings/knowledge": "Knowledge",
    "/settings": "Settings",
  }
  if (settingNames[pathname]) return settingNames[pathname]
  if (pathname.startsWith("/settings")) return "Settings"
  return routeNames[pathname] ?? (pathname.startsWith("/") ? "Chat" : "Waypoint")
}

/*
 * The chat shell.
 *
 * Chat is a top-level route of its own, not a console page: the sidebar beside a
 * conversation is the CONVERSATION LIST (folders, pins, recents) rather than the
 * app nav, so it cannot share the console's layout — that layout's whole job is
 * rendering `AppSidebar`. Both shells are the same shape (SidebarProvider /
 * SidebarInset / header / scroll wrapper) because they are the same product; what
 * differs is only what fills the sidebar and the page name in the header.
 *
 * Chat's page is a bounded flex column that scrolls internally, so the wrapper
 * below is `h-full` rather than `min-h-full` — the same distinction the console
 * layout documents at length. A floor would let the composer drift down the page.
 */
export default function Layout() {
  const location = useLocation()
  // Trailing slashes are not significant to the router but are to the name lookup.
  const pathname = location.pathname.replace(/\/+$/, "") || "/"
  const pageName = getPageName(pathname)

  useEffect(() => {
    document.title = pageName === "Waypoint" ? "Waypoint" : `${pageName} - Waypoint`
  }, [pageName])

  // Right-hand header slot for page-owned controls; see page-header-actions.tsx.
  const [headerActions, setHeaderActions] = useState<HTMLDivElement | null>(null)
  const isMobile = useIsMobile()
  /*
   * `/archive` counts as settings for the SHELL, not for the route.
   *
   * Archived chats belong to the settings column (that is where the entry lives), and the
   * column is what tells you where you are: rendering the conversation sidebar beside the
   * archive page made the click look like it had gone back to chat. The route stays its own
   * page - only which sidebar wraps it changes.
   */
  const isSettings = pathname.startsWith("/settings") || pathname.startsWith("/archive")
  const navigate = useNavigate()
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
      {/*
        Settings is its own area with its own column on a desktop: the
        conversation list navigates threads, and four configuration pages do not
        belong in it. On a phone there is no column at all - the pages carry
        their own navigation, so a sheet that only repeats four links would cost
        a tap and cover the content.
      */}
      {isSettings ? (
        isMobile ? null : <SettingsSidebar variant="inset" />
      ) : (
        <ChatSidebar variant="inset" />
      )}
      {/*
        `100dvh`, not `100svh`: on a phone the keyboard changes the DYNAMIC
        viewport, and `svh` (the smallest, keyboard-closed height) would leave
        the composer sitting under the keyboard. The inset keeps its 1rem
        margin so the card-in-shell look survives.
      */}
      <SidebarInset className="h-[100dvh] overflow-hidden md:h-[calc(100dvh-1rem)]">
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
            {isSettings && isMobile ? (
              /*
                No sidebar to open on a phone's settings page, so the header's
                left control is the way back instead of a dead trigger. It costs
                the page no vertical space, which the in-page back row did.
              */
              <Button
                type="button"
                variant="ghost"
                size="icon-sm"
                className="shrink-0 max-md:size-10"
                aria-label="Back to chat"
                onClick={() => navigate("/")}
              >
                <ArrowLeftIcon className="size-4" />
              </Button>
            ) : (
              <>
                <SidebarTrigger className="-ml-1 shrink-0 max-md:size-10" />
                <Separator
                  orientation="vertical"
                  className="mx-2 self-center! data-[orientation=vertical]:h-4"
                />
              </>
            )}
            <h1 className="min-w-0 truncate text-base font-medium">{pageName}</h1>
            {/*
              The slot shrinks (the page name beside it is the only other thing
              that yields) but never below its content's floor; the bell is fixed.
              `overflow-hidden` on the header is the backstop that keeps a page
              from ever painting outside the window.
            */}
            <div className="ms-auto flex min-w-0 items-center gap-2">
              <div ref={setHeaderActions} className="flex min-w-0 items-center gap-2 *:min-w-0" />
              <NotificationBell />
            </div>
          </div>
        </header>
        <PageHeaderSlotProvider slot={headerActions}>
          <div className="flex flex-1 flex-col min-h-0">
            <div className="@container/main flex flex-1 flex-col gap-2 min-h-0">
              <div className="flex flex-col gap-4 md:gap-6 flex-1 min-h-0">
                {/*
                  Chat owns its scroller (the message list); a second page-level
                  scroller could move the composer. Every OTHER page is ordinary
                  content and needs one, so it gets a ScrollArea here. The chat
                  branch fills the inset exactly instead.
                */}
                {/*
                  Chat owns its own transcript scroller; every other page is ordinary content and
                  scrolls here. `ScrollArea`, not a bare overflow div, so the page's bar is the same
                  quiet thumb the rest of the shell uses.
                */}
                {pathname === "/" ? (
                  <div
                    key={pathname}
                    className="flex min-h-0 flex-1 flex-col px-2 pt-3 pb-2 animate-in fade-in-0 duration-200 lg:px-6 lg:pt-4 lg:pb-4"
                  >
                    <Outlet />
                  </div>
                ) : (
                  <ScrollArea
                    key={pathname}
                    className="min-h-0 flex-1 animate-in fade-in-0 duration-200"
                    viewportClassName="px-2 pt-3 pb-2 lg:px-6 lg:pt-4 lg:pb-4"
                  >
                    <Outlet />
                  </ScrollArea>
                )}
              </div>
            </div>
          </div>
        </PageHeaderSlotProvider>
      </SidebarInset>
    </SidebarProvider>
  )
}
