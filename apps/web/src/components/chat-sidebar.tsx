"use client"

import * as React from "react"
import { Link } from "react-router-dom"
import { ArrowLeftIcon, ChevronRightIcon, SparklesIcon, ZapIcon } from "lucide-react"

import { AssistantSettingsPanel } from "@/components/assistant-settings-panel"
import { ChatHistory } from "@/components/chat-history"
import { NavSecondary, type NavSecondaryItem } from "@/components/nav-secondary"
import { NavUser } from "@/components/nav-user"
import { openAssistantSettingsTab, type AssistantSettingsTab } from "@/lib/assistant-settings-tab"
import { useConversationSelection } from "@/lib/conversation-selection"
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

/*
 * The chat sidebar.
 *
 * It is the CONVERSATION LIST, not the app nav. Chat became a top-level route so
 * each area owns exactly one sidebar: the console keeps the nav (Dashboard,
 * Providers, Settings), and chat gets the folders, pins and recents that used to
 * live inside the page as a resizable panel.
 *
 * The app nav is deliberately NOT repeated here, and this sidebar has no "Chat"
 * row of its own either: you are already on Chat, so a row that links to the page
 * you are looking at would be dead weight above the conversation list. A sidebar
 * that is half navigation and half history reads as two sidebars in one column,
 * and the history's own sections (folders, Recents) already provide the
 * structure.
 *
 * `ChatHistory` is rendered exactly as the page rendered it before — same
 * component, same props — so search, folder management, pins and the row menus
 * all keep working. This file adds a sidebar shell around it, the one link back
 * to the console, and nothing else.
 */

/*
 * The one navigation action this sidebar has.
 *
 * A single entry, not a nav block: the console's pages are what the console
 * sidebar is for, and listing them here would make this column read as two
 * sidebars stacked. It is rendered through `NavSecondary` in the console's own
 * idiom and with the same placement — `mt-auto` inside `SidebarContent`, right
 * above the user row — so "leave chat" sits in the same spot on both shells.
 */
const backToConsole: NavSecondaryItem[] = [
  { title: "Back to Console", url: "/console", icon: <ArrowLeftIcon /> },
]

/**
 * The console surfaces in Chat, and the tab each one should open on.
 *
 * Chat has no app nav by design, but these ARE part of answering the message
 * being typed: a question goes wrong because the gateway does not know a fact or
 * cannot load a skill, and the fix belongs one click away rather than behind a
 * dialog the user has to know to open first. The rows are the same five surfaces
 * as the panel's tabs, minus Instructions, which is the panel's opening state.
 */
const assistantShortcuts: { title: string; tab: AssistantSettingsTab }[] = [
  { title: "Memory", tab: "memory" },
  { title: "Quick answers", tab: "quick-answers" },
  { title: "Knowledge", tab: "knowledge" },
  { title: "Skills", tab: "skills" },
  { title: "Scheduled tasks", tab: "tasks" },
]

export function ChatSidebar({ ...props }: React.ComponentProps<typeof Sidebar>) {
  const { data: me } = useMe()
  const { activeId, open } = useConversationSelection()
  const [assistantOpen, setAssistantOpen] = React.useState(false)
  const user = {
    name: me?.name ?? "Waypoint User",
    email: me?.email ?? "user@example.com",
    avatar: "",
  }

  /*
   * Chat's own settings, reachable by name and by destination.
   *
   * The shortcut rows open the same dialog already switched to their tab; the
   * bare "Assistant" row opens it where it was left (the store's default is
   * Instructions). The dialog's own footer carries the link to the console page
   * these mirror, so the menu does not need to repeat a second navigation.
   *
   * They are buttons rather than links on purpose: the panel is mounted from THIS
   * component, so the state has to live here, and a row cannot navigate to
   * something that is not a route.
   */
  const footItems: NavSecondaryItem[] = [
    {
      title: "Assistant",
      url: "#assistant",
      icon: <SparklesIcon />,
      onSelect: () => setAssistantOpen(true),
    },
    ...assistantShortcuts.map((entry) => ({
      title: entry.title,
      url: `#assistant-${entry.tab}`,
      icon: <ChevronRightIcon />,
      onSelect: () => {
        openAssistantSettingsTab(entry.tab)
        setAssistantOpen(true)
      },
    })),
    ...backToConsole,
  ]

  return (
    <Sidebar collapsible="offcanvas" {...props}>
      <SidebarHeader>
        <SidebarMenu>
          <SidebarMenuItem>
            {/*
              The brand doubles as the way home on both shells, which is the
              sidebar convention; the labelled entry at the foot of the column is
              the one that says what it does.
            */}
            <SidebarMenuButton
              size="lg"
              className="data-[slot=sidebar-menu-button]:p-1.5!"
              render={<Link to="/console" />}
              aria-label="Waypoint console"
            >
              <div className="flex aspect-square size-8 items-center justify-center rounded-lg bg-sidebar-primary text-sidebar-primary-foreground">
                <ZapIcon className="size-4" />
              </div>
              <span className="text-base font-semibold">Waypoint</span>
            </SidebarMenuButton>
          </SidebarMenuItem>
        </SidebarMenu>
      </SidebarHeader>
      {/*
        The content column owns the height, and the history takes everything the
        console link does not: `min-h-0 flex-1` on both is what keeps the
        history's OWN scroller bounded, so a long list cannot push the console
        link and the user row off the bottom. `overflow-hidden` because the
        history scrolls itself — a second scroller here would move the sticky
        section headers out from under the surface they stick to.
      */}
      <SidebarContent className="flex min-h-0 flex-1 flex-col overflow-hidden">
        <ChatHistory activeId={activeId} onSelect={open} onNew={() => open(null)} />
        <NavSecondary items={footItems} className="mt-auto" />
      </SidebarContent>
      <SidebarFooter>
        <NavUser user={user} />
      </SidebarFooter>
      <AssistantSettingsPanel open={assistantOpen} onOpenChange={setAssistantOpen} />
    </Sidebar>
  )
}
