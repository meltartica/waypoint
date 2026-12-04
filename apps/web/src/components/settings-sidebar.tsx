import { Link } from "react-router-dom"
import {
  ArrowLeftIcon,
  BookOpenIcon,
  BrainIcon,
  MessageSquareTextIcon,
  SparklesIcon,
  ZapIcon,
} from "lucide-react"

import { NavMain, type NavMainItem } from "@/components/nav-main"
import { NavSecondary, type NavSecondaryItem } from "@/components/nav-secondary"
import {
  Sidebar,
  SidebarContent,
  SidebarFooter,
  SidebarHeader,
  SidebarMenu,
  SidebarMenuButton,
  SidebarMenuItem,
} from "@/components/ui/sidebar"

/*
 * The settings sidebar.
 *
 * Settings is its own area with its own column, not a section bolted onto the
 * conversation list: the chat sidebar exists to navigate threads, and putting
 * four configuration pages in it made the column read as two sidebars stacked -
 * the same problem the console's Assistant group had before it moved here.
 *
 * The shape is the console sidebar's top-to-middle: brand header, a labelled
 * group of icon-and-label rows, and a way back at the foot. `NavMain` is the
 * same component the console uses for its sections, so the current page is lit
 * from the pathname with no second notion of "active".
 */

const settingsItems: NavMainItem[] = [
  { title: "Instructions", url: "/chat/settings/instructions", icon: <SparklesIcon /> },
  { title: "Memory", url: "/chat/settings/memory", icon: <BrainIcon /> },
  { title: "Quick answers", url: "/chat/settings/quick-answers", icon: <MessageSquareTextIcon /> },
  { title: "Knowledge", url: "/chat/settings/knowledge", icon: <BookOpenIcon /> },
]

const backToChat: NavSecondaryItem[] = [
  { title: "Back to chat", url: "/chat", icon: <ArrowLeftIcon /> },
]

export function SettingsSidebar({ ...props }: React.ComponentProps<typeof Sidebar>) {
  return (
    <Sidebar collapsible="offcanvas" {...props}>
      <SidebarHeader>
        <SidebarMenu>
          <SidebarMenuItem>
            <SidebarMenuButton
              size="lg"
              className="data-[slot=sidebar-menu-button]:p-1.5!"
              render={<Link to="/chat" />}
              aria-label="Back to chat"
            >
              <div className="flex aspect-square size-8 items-center justify-center rounded-lg bg-sidebar-primary text-sidebar-primary-foreground">
                <ZapIcon className="size-4" />
              </div>
              <span className="text-base font-semibold">Waypoint</span>
            </SidebarMenuButton>
          </SidebarMenuItem>
        </SidebarMenu>
      </SidebarHeader>
      <SidebarContent className="flex min-h-0 flex-1 flex-col overflow-hidden">
        <NavMain label="Assistant" items={settingsItems} />
        <NavSecondary items={backToChat} className="mt-auto" />
      </SidebarContent>
      <SidebarFooter />
    </Sidebar>
  )
}
