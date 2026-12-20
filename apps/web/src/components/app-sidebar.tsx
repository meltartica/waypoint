"use client"

import * as React from "react"
import { Link } from "react-router-dom"

import { NavMain, type NavMainItem } from "@/components/nav-main"
import { NavSecondary, type NavSecondaryItem } from "@/components/nav-secondary"
import { NavUser } from "@/components/nav-user"
import { ConsoleSearchDialog, type ConsoleSearchPage } from "@/components/console-search"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { useMe } from "@/hooks/useApi"
import { documentUrl } from "@/lib/origins"
import { leaveDocument } from "@/boot"
import { hasPermission } from "@waypoint/types"
import {
  Sidebar,
  SidebarContent,
  SidebarFooter,
  SidebarHeader,
  SidebarMenu,
  SidebarMenuButton,
  SidebarMenuItem,
  useSidebar,
} from "@/components/ui/sidebar"
import {
  LayoutDashboardIcon,
  ListChecksIcon,
  CircleAlertIcon,
  ServerIcon,
  MessagesSquareIcon,
  InfoIcon,
  ZapIcon,
  BlocksIcon,
  GaugeIcon,
  TimerIcon,
  BoxesIcon,
  UsersIcon,
  BellIcon,
  ScrollTextIcon,
  SettingsIcon,
  SearchIcon,
  KeyIcon,
  CircleUserRoundIcon,
  SparklesIcon,
  PanelLeftCloseIcon,
} from "lucide-react"

type NavItem = {
  title: string
  url: string
  icon: React.ReactNode
  permission?: string
  onNavigate?: NavSecondaryItem["onNavigate"]
}

/*
 * The console nav, in two labelled groups.
 *
 * It used to be one flat run of thirteen rows, which left the reader to work out
 * from the icons alone that some of these are the gateway's own pages and some
 * are administration. The grouping is the only structure the column has, so the
 * labels carry it.
 *
 * The split is by what a row acts on, not by who may see it:
 *   Gateway     the routes, providers, models, tools and spend of the gateway
 *               itself
 *   Admin       accounts, credentials, notifications and the audit trail
 *
 * The Assistant group is GONE: Personalization, Skills and Scheduled tasks are
 * surfaces you reach for while working in a conversation, so they live in the
 * chat shell now (Settings in the user menu, and the two buttons under the
 * history toolbar). Their console routes still exist - a bookmark keeps working
 * - they are simply no longer advertised here.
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
        /*
         * MCP Servers belongs here rather than under Admin: an MCP server is a
         * tool the gateway itself offers a model, in the same sense that a
         * provider is an upstream it calls. The permission on it is about who may
         * configure one, not about what it is.
         */
        {
          title: "MCP Servers",
          url: "/mcp",
          icon: <BlocksIcon />,
          permission: "mcp.view",
        },
      ],
    },
    {
      label: "Analysis",
      items: [
        {
          title: "Requests",
          url: "/requests",
          icon: <ListChecksIcon />,
          permission: "usage.view",
        },
        {
          title: "Errors",
          url: "/errors",
          icon: <CircleAlertIcon />,
          permission: "usage.view",
        },
        {
          title: "Speed Test",
          url: "/speed-test",
          icon: <TimerIcon />,
        },
        {
          title: "Audit",
          url: "/audit",
          icon: <ScrollTextIcon />,
          permission: "settings.manage",
        },
      ],
    },
    {
      label: "Admin",
      items: [
        {
          title: "Users",
          url: "/users",
          icon: <UsersIcon />,
          permission: "users.view",
        },
        {
          title: "Webhooks",
          url: "/webhooks",
          icon: <BellIcon />,
          permission: "settings.manage",
        },
        {
          title: "Settings",
          url: "/settings",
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
   * entirely for `/` with its own navigation, so it reads as a way out, not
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
      // The other DOCUMENT, on its own origin (`/origins.js`): an absolute URL
      // when chat is served from :3100, a relative path in a single-origin run.
      url: documentUrl("chat", "/"),
      icon: <MessagesSquareIcon />,
      onNavigate: (event) => {
        event.preventDefault()
        leaveDocument(documentUrl("chat", "/"))
      },
    },
  ],
}

export function AppSidebar({
  onOpenAbout,
  ...props
}: React.ComponentProps<typeof Sidebar> & {
  /**
   * Opens the About dialog, which the LAYOUT owns.
   *
   * It used to be state and a `<AboutDialog>` inside this component, and on a phone
   * that was a bug: the whole sidebar is unmounted when the mobile sheet closes, so
   * closing the sheet to reveal the page also unmounted the dialog that had just been
   * opened by the same click. It reappeared the moment the sidebar came back, because
   * the state came back with it. Keeping the state above the sidebar makes the
   * dialog's lifetime independent of the sheet it was opened from.
   */
  onOpenAbout: () => void
}) {
  const { data: me } = useMe()
  const { isMobile, setOpenMobile } = useSidebar()
  const [searchOpen, setSearchOpen] = React.useState(false)
  const user = {
    name: me?.name || me?.username || "Waypoint User",
    email: me?.username ? `@${me.username}` : me?.email ?? "user@example.com",
    avatar: me?.avatar ?? "",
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
        ? {
            title: item.title,
            url: item.url,
            icon: item.icon,
            onSelect: () => {
              onOpenAbout()
              /*
               * The sidebar is a full-screen sheet on a phone, so leaving it open puts
               * the dialog on top of the menu that opened it: closing the sheet reveals
               * the page behind, and the dialog then reads as belonging to the page.
               * On a desktop the call is a no-op (it only moves `openMobile`), which is
               * why it is not guarded by `isMobile`.
               */
              setOpenMobile(false)
            },
          }
        : { title: item.title, url: item.url, icon: item.icon },
    )

  const extraSearchPages: (ConsoleSearchPage & { permission?: string })[] = [
    {
      title: "Personalization",
      url: "/personalization",
      icon: <SparklesIcon />,
      group: "Account",
    },
    {
      title: "API Keys",
      url: "/settings/keys",
      icon: <KeyIcon />,
      permission: "keys.view",
      group: "Account",
    },
    {
      title: "Account",
      url: "/account",
      icon: <CircleUserRoundIcon />,
      group: "Account",
    },
  ]
  const searchPages: ConsoleSearchPage[] = [
    ...navGroups.flatMap((group) =>
      group.items.map((item) => ({
        title: item.title,
        url: item.url,
        icon: item.icon,
        group: group.label,
      })),
    ),
    ...extraSearchPages.filter(
      (item) => !item.permission || hasPermission(me?.permissions ?? [], item.permission),
    ),
  ]

  /* Search is a dialog over the page, so on a phone the full-screen sheet has to
   * close first or it sits above the dialog the user just opened. */
  const openSearch = () => {
    setOpenMobile(false)
    setSearchOpen(true)
  }

  return (
    <>
      <Sidebar collapsible="offcanvas" {...props}>
      <SidebarHeader>
        <SidebarMenu>
          <SidebarMenuItem className="flex items-center gap-1">
            <SidebarMenuButton
              size="lg"
              className="data-[slot=sidebar-menu-button]:p-1.5!"
              render={<Link to="/" />}
            >
              <div className="flex aspect-square size-8 items-center justify-center rounded-lg bg-sidebar-primary text-sidebar-primary-foreground">
                <ZapIcon className="size-4" />
              </div>
              <span className="text-base font-semibold">Waypoint</span>
              <Badge variant="secondary" className="text-[10px] font-normal md:hidden">
                Console
              </Badge>
            </SidebarMenuButton>
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              className="shrink-0 max-md:size-10"
              aria-label="Search console"
              title="Search pages, providers and settings"
              onClick={openSearch}
            >
              <SearchIcon className="size-4 max-md:size-5" />
            </Button>
            {/* Desktop shell badge, placed beside the menu/collapse control. */}
            <Badge variant="secondary" className="hidden shrink-0 text-[10px] font-normal md:inline-flex">
              Console
            </Badge>
            {isMobile ? (
              <Button
                type="button"
                variant="ghost"
                size="icon-sm"
                className="shrink-0 max-md:size-10"
                aria-label="Collapse sidebar"
                title="Collapse sidebar"
                onClick={() => setOpenMobile(false)}
              >
                <PanelLeftCloseIcon className="size-4 max-md:size-5" />
              </Button>
            ) : null}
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
      </Sidebar>
      <ConsoleSearchDialog
        open={searchOpen}
        onOpenChange={setSearchOpen}
        pages={searchPages}
      />
    </>
  )
}
