import { AppSidebar } from "@/components/app-sidebar"
import {
  Breadcrumb,
  BreadcrumbItem,
  BreadcrumbLink,
  BreadcrumbList,
  BreadcrumbPage,
  BreadcrumbSeparator,
} from "@/components/ui/breadcrumb"
import { ScrollArea } from "@/components/ui/scroll-area"
import { Separator } from "@/components/ui/separator"
import {
  SidebarInset,
  SidebarProvider,
  SidebarTrigger,
} from "@/components/ui/sidebar"
import { Outlet, useLocation, Link } from "react-router-dom"
import { providerLabels } from "@/pages/Providers"

const routeNames: Record<string, string> = {
  "/": "Dashboard",
  "/providers": "Providers",
  "/compression": "Compression",
  "/chat": "Quick Chat",
  "/tokens": "Token Usage",
  "/settings": "Settings",
  "/settings/keys": "API Keys",
}

const parentRoutes: Record<string, string> = {
  "/settings/keys": "Settings",
}

function getPageName(pathname: string): string {
  if (routeNames[pathname]) return routeNames[pathname]
  const providerMatch = pathname.match(/^\/providers\/(.+)$/)
  if (providerMatch) return providerLabels[providerMatch[1]] ?? providerMatch[1]
  return "Waypoint"
}

function getParent(pathname: string): string | null {
  if (parentRoutes[pathname]) return parentRoutes[pathname]
  if (pathname.match(/^\/providers\/.+$/)) return "Providers"
  return null
}

export default function Layout() {
  const location = useLocation()
  const pageName = getPageName(location.pathname)
  const parent = getParent(location.pathname)

  return (
    <SidebarProvider>
      <AppSidebar />
      <SidebarInset>
        <header className="flex h-16 shrink-0 items-center gap-2 border-b px-4 sm:px-6">
          <div className="flex items-center gap-2">
            <SidebarTrigger className="-ml-1" />
            <Separator
              orientation="vertical"
              className="mr-2 data-[orientation=vertical]:h-4"
            />
            <Breadcrumb>
              <BreadcrumbList>
                <BreadcrumbItem className="hidden md:block">
                  <BreadcrumbLink asChild>
                    <Link to="/">Waypoint</Link>
                  </BreadcrumbLink>
                </BreadcrumbItem>
                {parent && (
                  <>
                    <BreadcrumbSeparator className="hidden md:block" />
                    <BreadcrumbItem className="hidden md:block">
                      <BreadcrumbLink asChild>
                        <Link to={location.pathname.split("/").slice(0, -1).join("/") || "/"}>
                          {parent}
                        </Link>
                      </BreadcrumbLink>
                    </BreadcrumbItem>
                  </>
                )}
                <BreadcrumbSeparator className="hidden md:block" />
                <BreadcrumbItem>
                  <BreadcrumbPage>{pageName}</BreadcrumbPage>
                </BreadcrumbItem>
              </BreadcrumbList>
            </Breadcrumb>
          </div>
        </header>
        <ScrollArea className="flex-1 h-0">
          <div className="p-4 sm:p-6">
            <Outlet />
          </div>
        </ScrollArea>
      </SidebarInset>
    </SidebarProvider>
  )
}
