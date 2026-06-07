import { AppSidebar } from "@/components/app-sidebar"
import {
  Breadcrumb,
  BreadcrumbItem,
  BreadcrumbLink,
  BreadcrumbList,
  BreadcrumbPage,
  BreadcrumbSeparator,
} from "@/components/ui/breadcrumb"
import { Separator } from "@/components/ui/separator"
import {
  SidebarInset,
  SidebarProvider,
  SidebarTrigger,
} from "@/components/ui/sidebar"
import { Outlet, useLocation } from "react-router-dom"
import { providerLabels, toApiName } from "@/pages/Providers"

const routeNames: Record<string, string> = {
  "/": "Dashboard",
  "/providers": "Providers",
  "/accounts": "Accounts",
  "/requests": "Requests",
  "/settings": "Settings",
  "/chat": "Quick Chat",
  "/tokens": "Token Usage",
}

function getPageName(pathname: string): string {
  // Exact match
  if (routeNames[pathname]) return routeNames[pathname]

  // Dynamic route: /providers/:name
  const providerMatch = pathname.match(/^\/providers\/(.+)$/)
  if (providerMatch) {
    const slug = providerMatch[1]
    return providerLabels[slug] ?? slug
  }

  return "Waypoint"
}

export default function Layout() {
  const location = useLocation()
  const pageName = getPageName(location.pathname)

  return (
    <SidebarProvider>
      <AppSidebar />
      <SidebarInset>
        <header className="flex h-16 shrink-0 items-center gap-2">
          <div className="flex items-center gap-2 px-4">
            <SidebarTrigger className="-ml-1" />
            <Separator
              orientation="vertical"
              className="mr-2 data-[orientation=vertical]:h-4"
            />
            <Breadcrumb>
              <BreadcrumbList>
                <BreadcrumbItem className="hidden md:block">
                  <BreadcrumbLink href="/">
                    Waypoint
                  </BreadcrumbLink>
                </BreadcrumbItem>
                <BreadcrumbSeparator className="hidden md:block" />
                <BreadcrumbItem>
                  <BreadcrumbPage>{pageName}</BreadcrumbPage>
                </BreadcrumbItem>
              </BreadcrumbList>
            </Breadcrumb>
          </div>
        </header>
        <div className="flex flex-1 flex-col gap-4 p-4 pt-0">
          <Outlet />
        </div>
      </SidebarInset>
    </SidebarProvider>
  )
}
