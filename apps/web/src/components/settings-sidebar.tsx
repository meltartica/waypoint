import { Link } from "react-router-dom"
import {
  ArchiveIcon,
  ArrowLeftIcon,
  BookOpenIcon,
  BrainIcon,
  MessageSquareTextIcon,
  PuzzleIcon,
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
  { title: "Instructions", url: "/settings/instructions", icon: <SparklesIcon /> },
  { title: "Memory", url: "/settings/memory", icon: <BrainIcon /> },
  { title: "Quick answers", url: "/settings/quick-answers", icon: <MessageSquareTextIcon /> },
  { title: "Knowledge", url: "/settings/knowledge", icon: <BookOpenIcon /> },
  { title: "Plugins", url: "/settings/plugins", icon: <PuzzleIcon /> },
  /*
   * Archived chats live in settings, not beside the conversation list: the sidebar is what
   * you are working on, and an archive is somewhere you go to look for something you put
   * away. It is a page of its own (`/archive`), listed here because this column is where a
   * person looks for "the things not in the list".
   */
  { title: "Archived", url: "/archive", icon: <ArchiveIcon /> },
]

const backToChat: NavSecondaryItem[] = [
  { title: "Back to chat", url: "/", icon: <ArrowLeftIcon /> },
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
              render={<Link to="/" />}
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
