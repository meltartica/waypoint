import { Link, useLocation } from "react-router-dom"

import {
  SidebarGroup,
  SidebarGroupContent,
  SidebarGroupLabel,
  SidebarMenu,
  SidebarMenuButton,
  SidebarMenuItem,
  useSidebar,
} from "@/components/ui/sidebar"
import { cn } from "@/lib/utils"

export type NavMainItem = {
  title: string
  url: string
  icon?: React.ReactNode
  /** Callers filter on this before passing; kept in the type for clarity. */
  permission?: string
}

/*
 * Is this row the page we are on?
 *
 * The console has one row per section but more routes than rows: providers have
 * a detail page (`/providers/:providerName`) and settings has a keys page
 * (`/settings/keys`). On those the section row is still the right row to
 * mark, so a row matches its own URL and anything beneath it.
 *
 * `/` is the exception and has to be, because it is the parent of every
 * other path: matching it by prefix would light up Dashboard on every page in the
 * console. It matches exactly, and only exactly.
 */
function isCurrent(pathname: string, url: string) {
  if (pathname === url) return true
  if (url === "/") return false
  return pathname.startsWith(`${url}/`)
}

/*
 * One labelled block of the console nav.
 *
 * The label is what makes the grouping legible: a flat run of thirteen rows gives
 * no hint that the first five are the gateway's own pages, the next three are
 * about the person using it, and the last five are administration. It is a
 * required prop rather than optional because an unlabelled group is just a list,
 * and a list is what this replaced.
 */
export function NavMain({ label, items }: { label: string; items: NavMainItem[] }) {
  const { pathname } = useLocation()
  const { isMobile, setOpenMobile } = useSidebar()

  return (
    <SidebarGroup>
      <SidebarGroupLabel>{label}</SidebarGroupLabel>
      <SidebarGroupContent>
        {isMobile ? (
          <div className="grid grid-cols-3 gap-2">
            {items.map((item) => {
              const active = isCurrent(pathname, item.url)
              return (
                <Link
                  key={item.title}
                  to={item.url}
                  aria-current={active ? "page" : undefined}
                  onClick={() => setOpenMobile(false)}
                  className={cn(
                    "flex min-h-20 touch-manipulation flex-col items-center justify-center gap-2 rounded-xl border border-border/60 bg-muted p-3 text-center text-xs font-medium transition-colors outline-none hover:bg-muted/70 focus-visible:ring-2 focus-visible:ring-ring/50 active:bg-accent",
                    active && "border-ring bg-accent text-accent-foreground",
                  )}
                >
                  <span
                    className={cn(
                      "text-muted-foreground [&_svg]:size-6",
                      active && "text-foreground",
                    )}
                  >
                    {item.icon}
                  </span>
                  <span className="leading-tight">{item.title}</span>
                </Link>
              )
            })}
          </div>
        ) : (
          <SidebarMenu>
            {items.map((item) => {
              const active = isCurrent(pathname, item.url)
              return (
                <SidebarMenuItem key={item.title}>
                  <SidebarMenuButton
                    tooltip={item.title}
                    isActive={active}
                    /*
                     * `isActive` is the visual state; this is the one assistive
                     * tech reads. Without it the highlight is a colour and nothing
                     * more, which is the whole of the information it carries.
                     */
                    aria-current={active ? "page" : undefined}
                    render={<Link to={item.url} />}
                  >
                    {item.icon}
                    <span>{item.title}</span>
                  </SidebarMenuButton>
                </SidebarMenuItem>
              )
            })}
          </SidebarMenu>
        )}
      </SidebarGroupContent>
    </SidebarGroup>
  )
}
