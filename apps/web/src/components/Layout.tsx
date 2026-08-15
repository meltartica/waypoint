import { AppSidebar } from "@/components/app-sidebar"
import { ScrollArea } from "@/components/ui/scroll-area"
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
  "/compression": "Compression",
  "/chat": "Quick Chat",
  "/tokens": "Token Usage",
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

  return (
    <SidebarProvider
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
          </div>
        </header>
        <div className="flex flex-1 flex-col min-h-0">
          <div className="@container/main flex flex-1 flex-col gap-2 min-h-0">
            <div className="flex flex-col gap-4 md:gap-6 flex-1 min-h-0">
              <ScrollArea className="flex-1 min-h-0">
                <div className="px-4 lg:px-6 min-h-full flex flex-col py-4">
                  <Outlet />
                </div>
              </ScrollArea>
            </div>
          </div>
        </div>
      </SidebarInset>
    </SidebarProvider>
  )
}
