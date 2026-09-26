"use client"

import * as React from "react"
import { Link } from "react-router-dom"

import { NavMain } from "@/components/nav-main"
import { NavSecondary } from "@/components/nav-secondary"
import { NavUser } from "@/components/nav-user"
import { useMe } from "@/hooks/useApi"
import { hasPermission } from "@waypoint/types"
import {
  Sidebar,
  SidebarContent,
  SidebarFooter,
  SidebarHeader,
  SidebarMenu,
  SidebarMenuButton,
  SidebarMenuItem,
} from "@/components/ui/sidebar"
import {
  LayoutDashboardIcon,
  ServerIcon,
  KeyIcon,
  CircleHelpIcon,
  ZapIcon,
  MessagesSquareIcon,
  BlocksIcon,
  GaugeIcon,
  BoxesIcon,
  UsersIcon,
} from "lucide-react"

const data = {
  navMain: [
    {
      title: "Dashboard",
      url: "/",
      icon: <LayoutDashboardIcon />,
      permission: "usage.view",
    },
    {
      title: "Providers",
      url: "/providers",
      icon: <ServerIcon />,
      permission: "accounts.view",
    },
    {
      title: "Chat",
      url: "/chat",
      icon: <MessagesSquareIcon />,
    },
    {
      title: "Models",
      url: "/models",
      icon: <BoxesIcon />,
      permission: "models.view",
    },
    {
      title: "Quota",
      url: "/quota",
      icon: <GaugeIcon />,
      permission: "quota.view",
    },
    {
      title: "MCP Servers",
      url: "/mcp",
      icon: <BlocksIcon />,
      permission: "mcp.view",
    },
    {
      title: "Users",
      url: "/users",
      icon: <UsersIcon />,
      permission: "users.view",
    },
  ],
  navSecondary: [
    {
      title: "Support",
      url: "#",
      icon: <CircleHelpIcon />,
    },
    {
      title: "API Keys",
      url: "/settings/keys",
      icon: <KeyIcon />,
      permission: "keys.view",
    },
  ],
}

export function AppSidebar({ ...props }: React.ComponentProps<typeof Sidebar>) {
  const { data: me } = useMe()
  const user = {
    name: me?.name ?? "Waypoint User",
    email: me?.email ?? "user@waypoint.dev",
    avatar: "",
  }

  // Entries gated on a permission are simply not rendered, so the nav matches
  // what the API will actually allow. This is presentation only — every route
  // re-checks server-side, so hiding is a courtesy, not the control.
  const navMain = data.navMain.filter(
    (item) => !item.permission || hasPermission(me?.permissions ?? [], item.permission),
  )
  const navSecondary = data.navSecondary.filter(
    (item) => !item.permission || hasPermission(me?.permissions ?? [], item.permission),
  )

  return (
    <Sidebar collapsible="offcanvas" {...props}>
      <SidebarHeader>
        <SidebarMenu>
          <SidebarMenuItem>
            <SidebarMenuButton
              size="lg"
              className="data-[slot=sidebar-menu-button]:p-1.5!"
              render={<Link to="/" />}
            >
              <div className="flex aspect-square size-8 items-center justify-center rounded-lg bg-sidebar-primary text-sidebar-primary-foreground">
                <ZapIcon className="size-4" />
              </div>
              <span className="text-base font-semibold">Waypoint</span>
            </SidebarMenuButton>
          </SidebarMenuItem>
        </SidebarMenu>
      </SidebarHeader>
      <SidebarContent>
        <NavMain items={navMain} />
        <NavSecondary items={navSecondary} className="mt-auto" />
      </SidebarContent>
      <SidebarFooter>
        <NavUser user={user} />
      </SidebarFooter>
    </Sidebar>
  )
}
