import { Link, useLocation } from "react-router-dom"

import {
  SidebarGroup,
  SidebarGroupContent,
  SidebarGroupLabel,
  SidebarMenu,
  SidebarMenuButton,
  SidebarMenuItem,
} from "@/components/ui/sidebar"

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
 * a detail page (`/console/providers/:providerName`) and settings has a keys page
 * (`/console/settings/keys`). On those the section row is still the right row to
 * mark, so a row matches its own URL and anything beneath it.
 *
 * `/console` is the exception and has to be, because it is the parent of every
 * other path: matching it by prefix would light up Dashboard on every page in the
 * console. It matches exactly, and only exactly.
 */
function isCurrent(pathname: string, url: string) {
  if (pathname === url) return true
  if (url === "/console") return false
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

  return (
    <SidebarGroup>
      <SidebarGroupLabel>{label}</SidebarGroupLabel>
      <SidebarGroupContent>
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
      </SidebarGroupContent>
    </SidebarGroup>
  )
}
