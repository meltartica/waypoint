"use client"

import * as React from "react"
import { Link, useNavigate } from "react-router-dom"
import {
  ArchiveIcon,
  ArrowLeftIcon,
  PanelLeftCloseIcon,
  SearchIcon,
  ZapIcon,
} from "lucide-react"

import { ChatHistory } from "@/components/chat-history"
import { ChatSearchDialog } from "@/components/chat-search"
import { NavSecondary, type NavSecondaryItem } from "@/components/nav-secondary"
import { NavUser } from "@/components/nav-user"
import { useConversationSelection } from "@/lib/conversation-selection"
import { setIncognitoMode, useIncognitoMode } from "@/lib/incognito-mode"
import { Empty, EmptyDescription, EmptyHeader, EmptyTitle } from "@/components/ui/empty"
import { documentUrl } from "@/lib/origins"
import { leaveDocument } from "@/boot"
import { useMe } from "@/hooks/useApi"
import { usePluginUi } from "@/hooks/usePlugins"
import { canUseConsole } from "@waypoint/types"
import { Button } from "@/components/ui/button"
import { Badge } from "@/components/ui/badge"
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
 * Search lives in the header as a glyph beside the brand, and opens a dialog:
 * a field at the foot of the column competed with the list for height and could
 * only search one scope at a time.
 *
 * `ChatHistory` is rendered exactly as the page rendered it before — same
 * component, same props — so folder management, pins and the row menus all keep
 * working. This file adds a sidebar shell around it, the one link back to the
 * console, and nothing else.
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
function backToConsole(enabled: boolean): NavSecondaryItem[] {
  if (!enabled) return [];
  const url = documentUrl("console", "/");
  return [
    {
      title: "Back to Console",
      // The other DOCUMENT, on its own origin (`/origins.js`): an absolute URL
      // when the console is served from :3000, a relative path otherwise. It is a
      // navigation, not a route change - see `NavSecondary`.
      url,
      icon: <ArrowLeftIcon />,
      onNavigate: (event) => {
        event.preventDefault();
        leaveDocument(url);
      },
    },
  ];
}

/**
 * What the conversation column says while incognito is on.
 *
 * It is not an empty list with a note - the list is GONE, because a row that looks clickable in a
 * private mode is a promise it cannot keep. What replaces it is the contract: nothing written, nothing
 * in history, nothing captured, and the way back out.
 */
function ChatHistoryIncognito({ onExit }: { onExit: () => void }) {
  return (
    <div className="flex min-h-0 flex-1 flex-col gap-3 p-2">
      <Empty className="border">
        <EmptyHeader>
          <EmptyTitle>Incognito</EmptyTitle>
          <EmptyDescription>
            Chats here are not saved. Nothing appears in your history, and no memory is captured.
          </EmptyDescription>
        </EmptyHeader>
      </Empty>
      <Button type="button" variant="outline" size="sm" onClick={onExit} className="w-full">
        Back to my chats
      </Button>
    </div>
  )
}

export function ChatSidebar({ ...props }: React.ComponentProps<typeof Sidebar>) {
  const { data: me, isLoading: meLoading } = useMe()
  const { activeId, open } = useConversationSelection()
  const { isMobile, setOpenMobile } = useSidebar()
  const incognito = useIncognitoMode()
  const navigate = useNavigate()
  const pluginUi = usePluginUi()
  const [searchOpen, setSearchOpen] = React.useState(false)

  /*
   * Leaving incognito from the sidebar returns to the saved chats rather than to a blank page: the
   * panel's button is the way out, and "which chat was I in before" is the only sensible answer.
   */
  const enterChat = () => {
    setIncognitoMode(false)
  }
  const user = {
    name: me?.name || me?.username || "Waypoint User",
    email: me?.username ? `@${me.username}` : me?.email ?? "user@example.com",
    avatar: me?.avatar ?? "",
  }

  /*
   * Search is a dialog over the conversation, so on a phone the sidebar sheet
   * has to get out of the way first: two overlays stacked on a 390px screen
   * leave the dialog behind a sheet the user then has to dismiss.
   */
  const closeMobile = () => {
    if (isMobile) setOpenMobile(false)
  }
  const go = (path: string) => {
    closeMobile()
    navigate(path)
  }
  const openSearch = () => {
    closeMobile()
    setSearchOpen(true)
  }

  /*
   * Pick a conversation AND make sure chat is the page on screen.
   *
   * The selection lives in a shared store, which the chat page reads - but
   * `/tasks` and `/skills` render their own pages, so selecting a
   * thread from there changed the store and nothing else: the sidebar row
   * highlighted and the page stayed put, which reads as being stuck.
   */
  const openConversation = (id: string | null) => {
    closeMobile()
    open(id)
    navigate("/")
  }

  return (
    <>
      <Sidebar collapsible="offcanvas" {...props}>
      <SidebarHeader>
        <SidebarMenu>
          {/*
            The brand row, with search on its right. The brand doubles as the way
            home on both shells, which is the sidebar convention; the labelled
            entry at the foot of the column is the one that says what it does.
            The search glyph sits in the same row rather than in the toolbar
            below, so it costs the conversation list no height at all.
          */}
          <SidebarMenuItem className="flex items-center gap-1">
            {/*
              The brand goes HOME, not to the console.
              
              It was an `<a>` to the console origin, so clicking the logo of the chat shell
              threw you out of chat - a brand click is "start over here", on every app this
              one is modelled on. Crossing shells has its own labelled row at the foot.
            */}
            <SidebarMenuButton
              size="lg"
              className="data-[slot=sidebar-menu-button]:p-1.5!"
              render={<Link to="/" onClick={closeMobile} />}
              aria-label="Waypoint chat, back to your chats"
            >
              <div className="flex aspect-square size-8 items-center justify-center rounded-lg bg-sidebar-primary text-sidebar-primary-foreground">
                <ZapIcon className="size-4" />
              </div>
              <span className="text-base font-semibold">Waypoint</span>
              <Badge variant="secondary" className="text-[10px] font-normal md:hidden">
                Chat
              </Badge>
            </SidebarMenuButton>
            {/* Search reads saved chats and messages, so it has nothing to search in incognito. */}
            {incognito ? null : (
              <Button
                type="button"
                variant="ghost"
                size="icon-sm"
                className="shrink-0 max-md:size-10"
                aria-label="Search"
                title="Search chats, messages and documents"
                onClick={openSearch}
              >
                <SearchIcon className="size-4 max-md:size-5" />
              </Button>
            )}
            {/* Desktop shell badge, placed beside the menu/collapse control. */}
            <Badge variant="secondary" className="hidden shrink-0 text-[10px] font-normal md:inline-flex">
              Chat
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
      {/*
        The content column owns the height, and the history takes everything the
        console link does not: `min-h-0 flex-1` on both is what keeps the
        history's OWN scroller bounded, so a long list cannot push the console
        link and the user row off the bottom. `overflow-hidden` because the
        history scrolls itself — a second scroller here would move the sticky
        section headers out from under the surface they stick to.
      */}
      <SidebarContent className="flex min-h-0 flex-1 flex-col overflow-hidden">
        {/*
          In incognito the history is not SHOWN, not merely not written: a list of saved chats beside
          a private conversation invites a click that would leave the mode without saying so. The
          panel says what the mode does, which is the only thing the column can usefully say when it
          has nothing to list.
        */}
        {incognito ? (
          <ChatHistoryIncognito onExit={enterChat} />
        ) : (
          <ChatHistory
            activeId={activeId}
            onSelect={openConversation}
            onNew={() => openConversation(null)}
            onOpenTasks={() => go("/tasks")}
            onOpenSkills={() => go("/skills")}
            onOpenPlugins={() => go("/plugins")}
            pluginNav={(pluginUi.data ?? []).flatMap((plugin) =>
              plugin.sidebar.map((item) => ({ id: plugin.id, label: item.label, icon: item.icon, page: item.page })),
            )}
            onOpenPluginPage={(id, page) => go(`/plugins/${id}/${page}`)}
          />
        )}
        {/*
          Hidden for a chat-only account: every console page is gated by its own
          permission, so the link would lead to a dashboard that 403s.
        */}
        <NavSecondary
          items={backToConsole(canUseConsole(me?.permissions ?? []))}
          className="mt-auto"
        />
      </SidebarContent>
      <SidebarFooter>
        {/*
          Settings moved into the user menu, below Notifications: it is an
          account-level surface, and the sidebar foot is chrome for the list.
        */}
        <NavUser
          user={user}
          loading={meLoading}
          onOpenSettings={() => go("/settings/instructions")}
        />
      </SidebarFooter>
    </Sidebar>
    {/*
      Both overlays live OUTSIDE the Sidebar on purpose. On a phone the sidebar is
      a Sheet, and closing the sheet unmounts its whole subtree: a search dialog
      mounted inside it would be destroyed by the very click that opens it
      (openSearch closes the sheet first). As siblings they survive either shell.
    */}
    <ChatSearchDialog
      open={searchOpen}
      onOpenChange={setSearchOpen}
      onOpenConversation={(id) => openConversation(id)}
      onOpenDocument={() => go("/settings/knowledge")}
    />
  </>
  )
}
