"use client"

import * as React from "react"
import { Link } from "react-router-dom"

import {
  SidebarGroup,
  SidebarGroupContent,
  SidebarMenu,
  SidebarMenuButton,
  SidebarMenuItem,
  useSidebar,
} from "@/components/ui/sidebar"

export type NavSecondaryItem = {
  title: string
  url: string
  icon: React.ReactNode
  /** An entry with this runs it instead of following `url`. */
  onSelect?: () => void
  /** An anchor that stays an anchor but lets the shell play its leave transition first. */
  onNavigate?: (event: React.MouseEvent<HTMLAnchorElement>) => void
}

/**
 * Does this entry leave the app's own origin?
 *
 * True for the `documentUrl()` result when the other shell is on another
 * origin, and false when it is the same one (dev, or a bare single-origin run).
 * An absolute URL is not something `Link` can route, so it must be an anchor.
 */
function isAbsolute(url: string) {
  return /^[a-z][a-z0-9+.-]*:\/\//i.test(url)
}

export function NavSecondary({
  items,
  ...props
}: {
  items: NavSecondaryItem[]
} & React.ComponentPropsWithoutRef<typeof SidebarGroup>) {
  const { setOpenMobile } = useSidebar()
  const close = () => setOpenMobile(false)
  return (
    <SidebarGroup {...props}>
      <SidebarGroupContent>
        <SidebarMenu>
          {items.map((item) => (
            <SidebarMenuItem key={item.title}>
              {item.onSelect ? (
                // The item opens a dialog, so it is a button, not a link: an
                // anchor with href="#" would also push a history entry.
                <SidebarMenuButton
                  className="max-md:min-h-10"
                  onClick={() => {
                    item.onSelect?.()
                    close()
                  }}
                >
                  {item.icon}
                  <span>{item.title}</span>
                </SidebarMenuButton>
              ) : (
                // An absolute URL is the OTHER document, on its own origin, so
                // it is a real navigation: `Link` would push a path this
                // bundle's router does not serve and then bounce through its
                // catch-all. `/origins.js` supplies the address, so the same
                // entry is relative in a single-origin development run.
                isAbsolute(item.url) ? (
                  <SidebarMenuButton
                    className="max-md:min-h-10"
                    render={
                      <a
                        href={item.url}
                        onClick={(event) => {
                          item.onNavigate?.(event)
                          close()
                        }}
                      />
                    }
                  >
                    {item.icon}
                    <span>{item.title}</span>
                  </SidebarMenuButton>
                ) : (
                  <SidebarMenuButton
                    className="max-md:min-h-10"
                    render={<Link to={item.url} onClick={close} />}
                  >
                    {item.icon}
                    <span>{item.title}</span>
                  </SidebarMenuButton>
                )
              )}
            </SidebarMenuItem>
          ))}
        </SidebarMenu>
      </SidebarGroupContent>
    </SidebarGroup>
  )
}
