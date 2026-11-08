"use client"

import * as React from "react"
import { Link } from "react-router-dom"

import {
  SidebarGroup,
  SidebarGroupContent,
  SidebarMenu,
  SidebarMenuButton,
  SidebarMenuItem,
} from "@/components/ui/sidebar"

export type NavSecondaryItem = {
  title: string
  url: string
  icon: React.ReactNode
  /** An entry with this runs it instead of following `url`. */
  onSelect?: () => void
}

export function NavSecondary({
  items,
  ...props
}: {
  items: NavSecondaryItem[]
} & React.ComponentPropsWithoutRef<typeof SidebarGroup>) {
  return (
    <SidebarGroup {...props}>
      <SidebarGroupContent>
        <SidebarMenu>
          {items.map((item) => (
            <SidebarMenuItem key={item.title}>
              {item.onSelect ? (
                // The item opens a dialog, so it is a button, not a link: an
                // anchor with href="#" would also push a history entry.
                <SidebarMenuButton onClick={item.onSelect}>
                  {item.icon}
                  <span>{item.title}</span>
                </SidebarMenuButton>
              ) : (
                // `Link`, like the main nav: this group now crosses shells (the
                // Chat entry leaves for `/chat`), and a raw anchor would reload
                // the whole app to get there.
                <SidebarMenuButton render={<Link to={item.url} />}>
                  {item.icon}
                  <span>{item.title}</span>
                </SidebarMenuButton>
              )}
            </SidebarMenuItem>
          ))}
        </SidebarMenu>
      </SidebarGroupContent>
    </SidebarGroup>
  )
}
