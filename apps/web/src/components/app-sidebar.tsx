"use client"

import * as React from "react"
import { Link } from "react-router-dom"

import { AboutDialog } from "@/components/about-dialog"
import { NavMain, type NavMainItem } from "@/components/nav-main"
import { NavSecondary, type NavSecondaryItem } from "@/components/nav-secondary"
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
  MessagesSquareIcon,
  InfoIcon,
  ZapIcon,
  Columns3Icon,
  BlocksIcon,
  GaugeIcon,
  BoxesIcon,
  UsersIcon,
  BellIcon,
  ScrollTextIcon,
  SettingsIcon,
  SparklesIcon,
  BookOpenIcon,
  CalendarClockIcon,
} from "lucide-react"

type NavItem = {
  title: string
  url: string
  icon: React.ReactNode
  permission?: string
}

/*
 * The console nav, in three labelled groups.
 *
 * It used to be one flat run of thirteen rows, which left the reader to work out
 * from the icons alone that some of these are the gateway's own pages, some are
 * about the person using it, and some are administration. The grouping is the
 * only structure the column has, so the labels carry it.
 *
 * The split is by what a row acts on, not by who may see it:
 *   Gateway     the routes, providers, models, tools and spend of the gateway
 *               itself
 *   Assistant   what the assistant knows about you and what it does for you;
 *               every route behind these acts on the caller's own account, so
 *               none carries a permission
 *   Admin       accounts, credentials, notifications and the audit trail
 *
 * Order within a group is the order it was already in, so nothing moved that did
 * not have to.
 */
const data: { navGroups: { label: string; items: NavMainItem[] }[]; navSecondary: NavItem[] } = {
  navGroups: [
    {
      label: "Gateway",
      items: [
        {
          title: "Dashboard",
          url: "/console",
          icon: <LayoutDashboardIcon />,
          permission: "usage.view",
        },
        {
          title: "Providers",
          url: "/console/providers",
          icon: <ServerIcon />,
          permission: "accounts.view",
        },
        /*
         * Chat is NOT here any more.
         *
         * It left the console for its own top-level route with its own sidebar, so
         * this nav lists console pages only. A row pointing back into a different
         * shell would read as "another console page" and then swap the entire
         * sidebar out from under the user. Both sidebars carry the crossing link
         * instead: `navSecondary` below, and the chat sidebar's own "Back to
         * Console".
         */
        {
          title: "Compare",
          url: "/console/compare",
          icon: <Columns3Icon />,
        },
        {
          title: "Models",
          url: "/console/models",
          icon: <BoxesIcon />,
          permission: "models.view",
        },
        {
          title: "Quota",
          url: "/console/quota",
          icon: <GaugeIcon />,
          permission: "quota.view",
        },
        /*
         * MCP Servers belongs here rather than under Admin: an MCP server is a
         * tool the gateway itself offers a model, in the same sense that a
         * provider is an upstream it calls. The permission on it is about who may
         * configure one, not about what it is.
         */
        {
          title: "MCP Servers",
          url: "/console/mcp",
          icon: <BlocksIcon />,
          permission: "mcp.view",
        },
      ],
    },
    {
      label: "Assistant",
      items: [
        {
          title: "Personalization",
          url: "/console/personalization",
          icon: <SparklesIcon />,
        },
        {
          title: "Skills",
          url: "/console/skills",
          icon: <BookOpenIcon />,
        },
        {
          title: "Scheduled tasks",
          url: "/console/tasks",
          icon: <CalendarClockIcon />,
        },
      ],
    },
    {
      label: "Admin",
      items: [
        {
          title: "Users",
          url: "/console/users",
          icon: <UsersIcon />,
          permission: "users.view",
        },
        {
          title: "Webhooks",
          url: "/console/webhooks",
          icon: <BellIcon />,
          permission: "settings.manage",
        },
        {
          title: "Audit log",
          url: "/console/audit",
          icon: <ScrollTextIcon />,
          permission: "settings.manage",
        },
        {
          title: "Settings",
          url: "/console/settings",
          icon: <SettingsIcon />,
          permission: "settings.manage",
        },
      ],
    },
  ],
  /*
   * The foot of the sidebar: the other shell, then the dialog.
   *
   * Chat sits here rather than in a group above because it leaves this sidebar
   * entirely for `/chat` with its own navigation, so it reads as a way out, not
   * as another console page. API Keys used to sit beside it; it lives in the
   * profile menu now (see `NavUser`), which is where the account's own
   * credentials belong.
   */
  navSecondary: [
    {
      title: "About Waypoint",
      url: "#",
      icon: <InfoIcon />,
    },
    {
      title: "Chat",
      url: "/chat",
      icon: <MessagesSquareIcon />,
    },
  ],
}

export function AppSidebar({ ...props }: React.ComponentProps<typeof Sidebar>) {
  const { data: me } = useMe()
  const [aboutOpen, setAboutOpen] = React.useState(false)
  const user = {
    name: me?.name ?? "Waypoint User",
    email: me?.email ?? "user@example.com",
    avatar: "",
  }

  // Entries gated on a permission are simply not rendered, so the nav matches
  // what the API will actually allow. This is presentation only — every route
  // re-checks server-side, so hiding is a courtesy, not the control. A group left
  // with no rows at all is dropped with them: a section header over nothing reads
  // as a page that failed to load.
  const navGroups = data.navGroups
    .map((group) => ({
      label: group.label,
      items: group.items.filter(
        (item) => !item.permission || hasPermission(me?.permissions ?? [], item.permission),
      ),
    }))
    .filter((group) => group.items.length > 0)
  const navSecondary: NavSecondaryItem[] = data.navSecondary
    .filter((item) => !item.permission || hasPermission(me?.permissions ?? [], item.permission))
    // One entry opens a dialog instead of navigating; Chat keeps its link.
    .map((item) =>
      item.title === "About Waypoint"
        ? { title: item.title, url: item.url, icon: item.icon, onSelect: () => setAboutOpen(true) }
        : { title: item.title, url: item.url, icon: item.icon },
    )

  return (
    <Sidebar collapsible="offcanvas" {...props}>
      <SidebarHeader>
        <SidebarMenu>
          <SidebarMenuItem>
            <SidebarMenuButton
              size="lg"
              className="data-[slot=sidebar-menu-button]:p-1.5!"
              render={<Link to="/console" />}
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
        {navGroups.map((group) => (
          <NavMain key={group.label} label={group.label} items={group.items} />
        ))}
        <NavSecondary items={navSecondary} className="mt-auto" />
      </SidebarContent>
      <SidebarFooter>
        <NavUser user={user} />
      </SidebarFooter>
      {/* Mounted once for the sidebar; the About entry only flips this state. */}
      <AboutDialog open={aboutOpen} onOpenChange={setAboutOpen} />
    </Sidebar>
  )
}
