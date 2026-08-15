"use client"

import * as React from "react"
import { Link } from "react-router-dom"

import { NavMain } from "@/components/nav-main"
import { NavSecondary } from "@/components/nav-secondary"
import { NavUser } from "@/components/nav-user"
import { useMe } from "@/hooks/useApi"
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
  SlidersHorizontalIcon,
  KeyIcon,
  CircleHelpIcon,
  ZapIcon,
  MessagesSquareIcon,
  ChartBarIcon,
} from "lucide-react"

const data = {
  navMain: [
    {
      title: "Dashboard",
      url: "/",
      icon: <LayoutDashboardIcon />,
    },
    {
      title: "Providers",
      url: "/providers",
      icon: <ServerIcon />,
    },
    {
      title: "Compression",
      url: "/compression",
      icon: <SlidersHorizontalIcon />,
    },
    {
      title: "Quick Chat",
      url: "/chat",
      icon: <MessagesSquareIcon />,
    },
    {
      title: "Token Usage",
      url: "/tokens",
      icon: <ChartBarIcon />,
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
        <NavMain items={data.navMain} />
        <NavSecondary items={data.navSecondary} className="mt-auto" />
      </SidebarContent>
      <SidebarFooter>
        <NavUser user={user} />
      </SidebarFooter>
    </Sidebar>
  )
}
