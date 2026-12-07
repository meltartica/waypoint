import * as React from "react"
import { useState } from "react"
import { useLocation } from "react-router-dom"
import {
  Archive,
  ArrowUpDown,
  BookOpen,
  CalendarClock,
  Check,
  ChevronDown,
  Download,
  Eye,
  Folder,
  FolderPlus,
  Loader2,
  MessageSquare,
  MoreHorizontal,
  Pencil,
  Pin,
  PinOff,
  Plus,
  Puzzle,
  Share2,
  SlidersHorizontal,
  Trash2,
  X,
} from "lucide-react"
import { Button } from "@/components/ui/button"
import { PluginIcon } from "@/components/plugin-icon"
import {
  SidebarMenu,
  SidebarMenuButton,
  SidebarMenuItem,
} from "@/components/ui/sidebar"
import { Input } from "@/components/ui/input"
import { ScrollArea } from "@/components/ui/scroll-area"
import { Skeleton } from "@/components/ui/skeleton"
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import { cn } from "@/lib/utils"
import { toast } from "@/lib/notify"
import api from "@/lib/api"
import { useLocalStorage } from "@/hooks/use-local-storage"
import {
  useConversations,
  useCreateFolder,
  useDeleteConversation,
  useDeleteFolder,
  useFolders,
  useUpdateConversation,
  useUpdateFolder,
  type ConversationFolder,
  type ConversationSummary,
} from "@/hooks/useConversations"

/**
 * Storage key for the catch-all section's collapsed state.
 *
 * A reserved string rather than a folder id, so that section can share the same
 * `Record<string, boolean>` as the real folders. Folder ids are cuids, so this
 * cannot collide with one, and the value is deliberately still `__unfiled`
 * rather than matching the "Recents" label: it is a stored key, and renaming it
 * to follow a label change would silently discard everyone's collapsed state.
 */
const UNFILED_KEY = "__unfiled"

/** The Projects section folds as one block, on top of each project folding on its own. */
const PROJECTS_KEY = "__projects"

/**
 * The one section-header treatment.
 *
 * Folders, Pinned, "Recents" and the date buckets under it each used to carry
 * their own label size, their own padding and their own count colour, which is
 * most of what made the list read as assembled rather than designed. They all
 * render through `SectionHeader` now, and what distinguishes one header from
 * another is structural (a chevron when the section folds, a menu when it owns
 * one) rather than a different set of classes.
 *
 * The sticky positioning and the backdrop are part of the treatment, so a header
 * always covers the rows scrolling under it. The backdrop is `bg-sidebar` rather
 * than `bg-background` because these headers sit ON the sidebar surface: in the
 * dark theme the two differ by a visible step, which bands every sticky header.
 *
 * The height is `h-8` and the nested offset below is stated in the same units:
 * a date bucket inside "Recents" pins one header lower (`top-8`), and the two
 * numbers have to move together or the buckets slide under the parent header.
 */
const SECTION_HEADER_CLASS =
  "sticky top-0 z-20 flex h-8 shrink-0 items-center gap-1 bg-sidebar/95 px-3 backdrop-blur"

/**
 * A section header's label: sentence case, small, quiet.
 *
 * These were uppercase and letter-tracked, which put the list's own furniture
 * in competition with its content: every header shouted as loudly as the titles
 * beneath it. Sentence case at the same size reads as a divider, which is what
 * a header is. Sentence case also means the strings themselves normalise
 * ("Previous 7 days", not "PREVIOUS 7 DAYS").
 */
const SECTION_LABEL_CLASS =
  "truncate text-[11px] font-medium text-muted-foreground"

/**
 * The right-hand numeric meta, shared by a header's count and a row's date.
 *
 * One class for both is what keeps them in the same column: the slot after each
 * is always laid out, so a header's count and a row's date end at the same x.
 */
const META_CLASS = "shrink-0 text-[10px] tabular-nums text-muted-foreground/70"

/**
 * An options trigger, in a row or in a header.
 *
 * The box and the transition are shared; the reveal is per context, because the
 * two live in different groups (`group/row`, `group/section`).
 */
const MENU_BUTTON_CLASS = "shrink-0 transition-opacity"

/**
 * A section header, for every kind of section.
 *
 * `menu` is a node rather than a flag so the caller keeps ownership of its own
 * dialog state, and the slot around it is ALWAYS laid out — even when empty —
 * because that is what keeps a section's count in the same column as a row's
 * date instead of drifting 28px right on the sections that have no menu.
 */
function SectionHeader({
  label,
  count,
  collapsible = false,
  collapsed = false,
  onToggleCollapsed,
  menu,
  prominent = false,
}: {
  label: string
  count: number
  collapsible?: boolean
  collapsed?: boolean
  onToggleCollapsed?: () => void
  menu?: React.ReactNode
  /**
   * The section that holds the conversations: a larger label, and the chevron AFTER the
   * text instead of in front of it.
   *
   * It reads as a heading rather than as one more row in a column of them, and the arrow
   * no longer indents the only label on the page that matters most. The chevron is still a
   * chevron, so "collapsed" is the same gesture as everywhere else.
   */
  prominent?: boolean
}) {
  const body = (
    <>
      <span className={cn(SECTION_LABEL_CLASS, prominent && "text-sm font-semibold text-foreground")}>
        {label}
      </span>
      <span className={cn(META_CLASS, "ms-auto ps-2")}>{count}</span>
    </>
  )

  return (
    <div className={cn(SECTION_HEADER_CLASS, "group/section")}>
      {collapsible ? (
        <button
          type="button"
          onClick={onToggleCollapsed}
          aria-expanded={!collapsed}
          className="flex min-w-0 flex-1 items-center gap-1 text-start"
        >
          {/*
            One rotating chevron rather than two swapping icons: the state has to
            read at a glance down a column of sections, and a glyph that turns is
            quieter than a pair that changes identity. The 18px lead below is
            this chevron plus its gap, so a header without one still starts its
            label in the same column.
          */}
          {!prominent && (
            <ChevronDown
              className={cn(
                "size-3.5 shrink-0 text-muted-foreground transition-transform",
                collapsed && "-rotate-90",
              )}
            />
          )}
          {body}
          {prominent && (
            <ChevronDown
              className={cn(
                "-me-1 size-4 shrink-0 text-muted-foreground transition-transform",
                collapsed && "-rotate-90",
              )}
            />
          )}
        </button>
      ) : (
        <div className="flex min-w-0 flex-1 items-center ps-[18px]">{body}</div>
      )}
      <span className="flex size-6 shrink-0 items-center justify-center">{menu}</span>
    </div>
  )
}

/**
 * One quiet treatment for every state that has no rows to show.
 *
 * "History is empty", "nothing matched", "the load failed" and "this folder has
 * nothing in it yet" are all the same sentence-shaped pause in the same place,
 * so a state that changes only has to say what changed.
 */
function HistoryNotice({
  children,
  className,
}: {
  children: React.ReactNode
  className?: string
}) {
  return (
    <p className={cn("px-3 py-4 text-center text-xs leading-relaxed text-muted-foreground", className)}>
      {children}
    </p>
  )
}

/**
 * The API's own error message, when there is one.
 *
 * A duplicate folder name is answered 409 with a message written for the user
 * ("A folder called "work" already exists."), so showing it beats inventing a
 * generic failure — the whole point of that message is that the person can fix
 * the name immediately.
 */
function apiErrorMessage(err: any, fallback: string): string {
  return err?.response?.data?.error?.message ?? err?.message ?? fallback
}

/**
 * A short, scannable date for one row.
 *
 * The group header answers "roughly when"; this answers "which one". Two threads
 * started the same day are indistinguishable from the header alone, and with a
 * young account every conversation lands in the same bucket — so the grouping is
 * only useful if each row also carries its own time.
 *
 * Today shows a TIME rather than the word "Today", because that is the detail
 * that separates two conversations a few minutes apart. Anything older shows a
 * date: past today the exact minute stops mattering and the day is what you are
 * looking for.
 */
/**
 * A whole conversation as plain text, for the clipboard and the share sheet.
 *
 * Assistant turns are flattened from their segments (reasoning and tool rows are part of
 * the record) - the same rule the server's Markdown export follows, so a shared text and a
 * downloaded file tell the same story.
 */
function transcriptToText(detail: { title: string; messages: any[] }): string {
  const body = detail.messages
    .map((m) => {
      const who = m.role === "user" ? "You" : m.model || m.provider || "Assistant"
      const text = Array.isArray(m.segments)
        ? m.segments
            .map((seg: any) =>
              seg?.kind === "text"
                ? seg.text
                : seg?.kind === "thought"
                  ? `[thinking] ${seg.text}`
                  : seg?.kind === "tool"
                    ? `[tool ${seg.name}${seg.ok === false ? " failed" : ""}]`
                    : "",
            )
            .filter(Boolean)
            .join("\n")
        : m.content
      return `${who}:\n${text}`
    })
    .join("\n\n")
  return `${detail.title}\n\n${body}`
}

function formatRowDate(value: string | Date): string {
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return ""

  const startOfToday = new Date()
  startOfToday.setHours(0, 0, 0, 0)

  return date >= startOfToday
    ? date.toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" })
    : date.toLocaleDateString("en-US", { month: "short", day: "numeric" })
}

/** One row: click to open, with rename / pin / delete behind a menu. */
function ConversationRow({
  conversation,
  active,
  show,
  onSelect,
  onRename,
  onTogglePin,
  onDelete,
  onArchive,
  onShare,
  onDownload,
  folders,
  onMove,
}: {
  conversation: ConversationSummary
  active: boolean
  /** Which halves of the subtitle to draw; see the "Show" menu. */
  show: { time: boolean; count: boolean }
  onSelect: () => void
  onRename: (title: string) => void
  onTogglePin: () => void
  onDelete: () => void
  /** Share this chat as text: the clipboard, or the OS share sheet where there is one. */
  onShare: () => Promise<void> | void
  /** Download the transcript. The API owns the format; this only asks for it. */
  onDownload: () => Promise<void> | void
  /** Folders this chat can be moved into. */
  folders: ConversationFolder[]
  /** `null` files it under Recents. */
  onMove: (folderId: string | null) => void
  onArchive: (archived: boolean) => void
}) {
  const [editing, setEditing] = useState<string | null>(null)
  const [menuOpen, setMenuOpen] = useState(false)
  const [confirmOpen, setConfirmOpen] = useState(false)

  if (editing !== null) {
    return (
      // The input replaces the row's own box: same height, same edges, so
      // renaming a chat does not move the list under the pointer.
      <div className="flex items-center gap-1">
        <Input
          autoFocus
          defaultValue={editing}
          onKeyDown={(e) => {
            if (e.key === "Enter") {
              const v = (e.target as HTMLInputElement).value.trim()
              if (v) onRename(v)
              setEditing(null)
            }
            if (e.key === "Escape") setEditing(null)
          }}
          // Blur commits rather than cancels: clicking away after typing a name
          // is a normal way to finish, and discarding it would feel like a loss.
          onBlur={(e) => {
            const v = e.target.value.trim()
            if (v && v !== editing) onRename(v)
            setEditing(null)
          }}
        />
        <Button size="icon" variant="ghost" onClick={() => setEditing(null)}>
          <Check className="size-3.5" />
          <span className="sr-only">Keep this name</span>
        </Button>
      </div>
    )
  }

  return (
    <>
      <div
        className={cn(
          /*
           * `relative`: the hover controls sit in the row's own left padding, over the text
           * once it slides. One line, no leading tile.
           *
           * The tile was a rounded square in front of every title - the same shape for a
           * chat, a pinned chat and a chat with nothing in it. At this density the icon was
           * the widest thing in the row and carried no information the title did not, so it
           * went; the row is now the title, a pin when it has one, and the menu.
           *
           * ChatGPT is the reference the ask pointed at: `py-1.5`, 14px text, menu on hover,
           * and the date/count demoted to a tooltip rather than a second line.
           */
          "group/row relative flex items-center gap-1 rounded-lg pe-1 ps-2 transition-colors",
          active ? "bg-accent text-foreground" : "hover:bg-accent/50",
        )}
      >
        {/*
          The hover control: the PIN, and nothing else.

          It held pin, share and download - three 24px targets that slid in over the row's
          left edge and pushed the title 80px right. Two of the three were duplicates: Share
          and Download are menu items two clicks away on the same row, and an action that is
          already reachable did not need a second, unlabelled home in the narrowest part of the
          sidebar. One button means one target, a title that only steps aside by its width, and
          a row that still reads as a title rather than a toolbar.

          `pointer-events-none` while hidden is load-bearing: an `opacity-0` element still
          takes clicks, so the invisible cluster was swallowing taps on the left of every row -
          opening a chat by clicking its title needed the pointer past 80px.
        */}
        <div
          className={cn(
            "absolute start-1 top-1/2 z-10 flex -translate-y-1/2 items-center",
            "opacity-0 transition-all duration-200 ease-out",
            "pointer-events-none -translate-x-1",
            "group-hover/row:pointer-events-auto group-hover/row:translate-x-0 group-hover/row:opacity-100",
            "group-focus-within/row:pointer-events-auto group-focus-within/row:translate-x-0 group-focus-within/row:opacity-100",
          )}
        >
          <Button
            size="icon-xs"
            variant="ghost"
            aria-label={conversation.pinned ? "Unpin" : "Pin"}
            title={conversation.pinned ? "Unpin" : "Pin to the top"}
            onClick={onTogglePin}
          >
            {conversation.pinned ? <PinOff className="size-3.5" /> : <Pin className="size-3.5" />}
          </Button>
        </div>

<button
          type="button"
          onClick={onSelect}
          className="flex min-w-0 flex-1 flex-col gap-0.5 py-1.5 pe-2 text-start transition-transform duration-200 ease-out group-hover/row:translate-x-7 group-focus-within/row:translate-x-7"
          title={conversation.title}
        >
          <span className="truncate text-sm font-medium leading-snug">{conversation.title}</span>
          {/*
            The when and the how-much, kept. They are the two things that separate
            two conversations with similar titles, and the row is still two lines
            short even with them - the leading tile was the expensive part.
          */}
          {show.time || show.count ? (
            <span className="truncate text-[11px] leading-snug text-muted-foreground/70">
              {show.time ? formatRowDate(conversation.updatedAt) : null}
              {show.time && show.count ? (
                <span className="px-1 text-muted-foreground/40">·</span>
              ) : null}
              {show.count
                ? `${conversation.messageCount} message${conversation.messageCount === 1 ? "" : "s"}`
                : null}
            </span>
          ) : null}
        </button>
        {/*
          The pin is a GLYPH at the right, not a filled tile at the left: it marks the row
          without being the first thing the eye lands on, and it stays visible (a pinned row
          should say so when you are not hovering it).
        */}
        {/*
          Generating right now - but only for a chat you are NOT already reading. While the answer is
          on screen the transcript is its own indicator (the live turn says "Thinking…"), and a second
          spinner in the list reads as "another chat is busy" while you are looking at this one.
        */}
        {conversation.running && !active ? (
          <span className="shrink-0" title="Generating" aria-label="Generating">
            <Loader2 className="size-3.5 animate-spin text-muted-foreground" />
          </span>
        ) : null}
        {conversation.pinned ? (
          <Pin className="size-3 shrink-0 text-muted-foreground" aria-label="Pinned" />
        ) : null}
        <DropdownMenu open={menuOpen} onOpenChange={setMenuOpen}>
          <DropdownMenuTrigger
            render={
              <Button
                size="icon-xs"
                variant="ghost"
                /*
                 * `relative z-10`: the title translates right on hover, and a transformed
                 * element paints - and hit-tests - as its own stacking context. Without this
                 * the menu sat UNDER the slid title, so the row highlighted on hover but the
                 * button never received the click.
                 */
                className={cn(
                  MENU_BUTTON_CLASS,
                  "relative z-10 opacity-0 group-hover/row:opacity-100 group-focus-within/row:opacity-100",
                  menuOpen && "opacity-100",
                )}
                aria-label="Conversation options"
              />
            }
          >
            <MoreHorizontal className="size-3.5" />
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end">
            <DropdownMenuItem onClick={onTogglePin}>
              {conversation.pinned ? (
                <>
                  <PinOff className="me-2 size-3.5" />
                  Unpin
                </>
              ) : (
                <>
                  <Pin className="me-2 size-3.5" />
                  Pin
                </>
              )}
            </DropdownMenuItem>
            <DropdownMenuItem onClick={() => setEditing(conversation.title)}>
              <Pencil className="me-2 size-3.5" />
              Rename
            </DropdownMenuItem>
            {/*
              Filing a chat lives here rather than as a drag target: the sidebar
              is narrow and a drag needs a visible drop zone per folder, which
              costs rows of vertical space on the one surface that must stay
              scannable. The menu lists every folder, so the destination is chosen
              by name instead of by aim.
            */}
            <DropdownMenuSub>
              <DropdownMenuSubTrigger>
                <Folder className="me-2 size-3.5" />
                Move to folder
              </DropdownMenuSubTrigger>
              <DropdownMenuSubContent>
                {folders.map((f) => (
                  <DropdownMenuItem key={f.id} onClick={() => onMove(f.id)}>
                    {/* A tick, not a disabled row: the current location is worth
                        showing, and disabling it would make the menu look broken
                        for the one folder that is already correct. */}
                    {conversation.folderId === f.id ? (
                      <Check className="me-2 size-3.5" />
                    ) : (
                      <Folder className="me-2 size-3.5" />
                    )}
                    <span className="truncate">{f.name}</span>
                  </DropdownMenuItem>
                ))}
                {folders.length > 0 && <DropdownMenuSeparator />}
                <DropdownMenuItem
                  onClick={() => onMove(null)}
                  /*
                   * Always offered, even when the chat is already unfiled: this
                   * is the only way to TAKE a chat out of a folder, and hiding it
                   * in the one case where it is a no-op is cheaper than making
                   * the control appear and disappear as chats move around.
                   */
                >
                  {conversation.folderId === null ? (
                    <Check className="me-2 size-3.5" />
                  ) : (
                    <MessageSquare className="me-2 size-3.5" />
                  )}
                  Recents
                </DropdownMenuItem>
              </DropdownMenuSubContent>            </DropdownMenuSub>
            <DropdownMenuSeparator />
            {/*
              Archive, not delete: the chat leaves the sidebar and stays readable on the
              Archive page, which is the reversible version of the action beside it.
            */}
            <DropdownMenuItem onClick={() => void onShare()}>
              <Share2 className="me-2 size-3.5" />
              Share as text
            </DropdownMenuItem>
            <DropdownMenuItem onClick={() => void onDownload()}>
              <Download className="me-2 size-3.5" />
              Download
            </DropdownMenuItem>
            <DropdownMenuItem onClick={() => onArchive(!conversation.archivedAt)}>
              <Archive className="me-2 size-3.5" />
              {conversation.archivedAt ? "Restore" : "Archive"}
            </DropdownMenuItem>
            <DropdownMenuItem variant="destructive" onClick={() => setConfirmOpen(true)}>
              <Trash2 className="me-2 size-3.5" />
              Delete
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      </div>

      {/*
        Deleting is confirmed because it takes the whole transcript with it and
        there is no undo — the conversation and all of its messages are removed.
        Uses the shared `Dialog` primitive; this repo has no `alert-dialog`.
      */}
      <Dialog open={confirmOpen} onOpenChange={setConfirmOpen}>
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>Delete this conversation?</DialogTitle>
            <DialogDescription>
              “{conversation.title}” and its {conversation.messageCount} message
              {conversation.messageCount === 1 ? "" : "s"} will be permanently removed. This cannot be
              undone.
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="outline" onClick={() => setConfirmOpen(false)}>
              Cancel
            </Button>
            {/* `variant="destructive"` — the confirm button should look like what
                it does, so it is not confused with the safe action beside it. */}
            <Button
              variant="destructive"
              onClick={() => {
                onDelete()
                setConfirmOpen(false)
              }}
            >
              Delete
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  )
}

/** The actions every row needs, gathered so a section cannot pass a subset. */
interface RowHandlers {
  activeId: string | null
  show: { time: boolean; count: boolean }
  /** Archive or restore; the row decides the label from `conversation.archivedAt`. */
  onArchive: (id: string, archived: boolean) => void
  folders: ConversationFolder[]
  onSelect: (id: string) => void
  onRename: (id: string, title: string) => void
  onTogglePin: (id: string, pinned: boolean) => void
  onMove: (id: string, folderId: string | null) => void
  onDelete: (id: string) => void
  onShare: (id: string, title: string) => Promise<void> | void
  onDownload: (id: string) => Promise<void> | void
}

/**
 * One section's rows.
 *
 * Shared between folder sections and the date buckets so the two cannot drift —
 * a folder row and a date-group row are the same row, and duplicating the
 * mapping is how one of them quietly loses the move-to-folder item.
 */
function ChatRowList({
  items,
  handlers,
}: {
  items: ConversationSummary[]
  handlers: RowHandlers
}) {
  return (
    <div className="space-y-0.5 px-1">
      {items.map((c) => (
        <ConversationRow
          key={c.id}
          conversation={c}
          active={c.id === handlers.activeId}
          show={handlers.show}
          folders={handlers.folders}
          onSelect={() => handlers.onSelect(c.id)}
          onRename={(title) => handlers.onRename(c.id, title)}
          onTogglePin={() => handlers.onTogglePin(c.id, !c.pinned)}
          onMove={(folderId) => handlers.onMove(c.id, folderId)}
          onArchive={(archived) => handlers.onArchive(c.id, archived)}
          onShare={() => handlers.onShare(c.id, c.title)}
          onDownload={() => handlers.onDownload(c.id)}
          onDelete={() => handlers.onDelete(c.id)}
        />
      ))}
    </div>
  )
}

/**
 * One user-made folder: a collapsible header with its chats underneath.
 *
 * The header is sticky like the date headers, so a long folder keeps its name
 * (and its collapse control) on screen while you scroll through it.
 */
function FolderSection({
  folder,
  items,
  collapsed,
  onToggleCollapsed,
  onRenameFolder,
  onDeleteFolder,
  handlers,
}: {
  folder: ConversationFolder
  items: ConversationSummary[]
  collapsed: boolean
  onToggleCollapsed: () => void
  onRenameFolder: (name: string) => void
  onDeleteFolder: () => void
  handlers: RowHandlers
}) {
  const [editing, setEditing] = useState<string | null>(null)
  const [confirmOpen, setConfirmOpen] = useState(false)

  // Same inline-rename shape as a conversation row: an input where the label
  // was, Enter or blur commits, Escape abandons. One interaction to learn.
  if (editing !== null) {
    return (
      <div className="mb-1">
        {/* The input stands where the header was, on the header's own keyline. */}
        <div className="flex items-center gap-1 px-3">
          <Input
            autoFocus
            defaultValue={editing}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                const v = (e.target as HTMLInputElement).value.trim()
                if (v) onRenameFolder(v)
                setEditing(null)
              }
              if (e.key === "Escape") setEditing(null)
            }}
            onBlur={(e) => {
              const v = e.target.value.trim()
              if (v && v !== editing) onRenameFolder(v)
              setEditing(null)
            }}
          />
          <Button size="icon" variant="ghost" onClick={() => setEditing(null)}>
            <Check className="size-3.5" />
            <span className="sr-only">Keep this name</span>
          </Button>
        </div>
      </div>
    )
  }

  return (
    <div className="mb-1">
      <SectionHeader
        label={folder.name}
        count={items.length}
        collapsible
        collapsed={collapsed}
        onToggleCollapsed={onToggleCollapsed}
        menu={
          <DropdownMenu>
            <DropdownMenuTrigger
              render={
                <Button
                  size="icon-xs"
                  variant="ghost"
                  className={cn(
                    MENU_BUTTON_CLASS,
                    "opacity-0 group-hover/section:opacity-100 group-focus-within/section:opacity-100",
                  )}
                />
              }
            >
              <MoreHorizontal className="size-3.5" />
              <span className="sr-only">{folder.name} options</span>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end">
              <DropdownMenuItem onClick={() => setEditing(folder.name)}>
                <Pencil className="me-2 size-3.5" />
                Rename
              </DropdownMenuItem>
              <DropdownMenuItem variant="destructive" onClick={() => setConfirmOpen(true)}>
                <Trash2 className="me-2 size-3.5" />
                Delete folder
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        }
      />

      {!collapsed &&
        (items.length > 0 ? (
          <ChatRowList items={items} handlers={handlers} />
        ) : (
          /*
           * An empty folder is still rendered, with a line saying how to fill it.
           * Hiding it until it had contents would make a newly created folder
           * vanish on creation — the one moment the user is looking for it — and
           * there would be nowhere to move a chat into.
           */
          <HistoryNotice className="py-1.5">
            Empty. Use a chat's menu to move one here.
          </HistoryNotice>
        ))}

      {/*
        The confirmation says the opposite of the conversation-delete dialog on
        purpose, and that difference has to be explicit: the two are one click
        apart, and someone who has learned "delete removes everything" would
        otherwise expect their chats to go with the folder.
      */}
      <Dialog open={confirmOpen} onOpenChange={setConfirmOpen}>
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>Delete “{folder.name}”?</DialogTitle>
            <DialogDescription>
              {items.length === 0
                ? "The folder is empty, so nothing else changes."
                : `The ${items.length === 1 ? "conversation" : `${items.length} conversations`} inside will move to Recents. Nothing is deleted, only the folder.`}
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="outline" onClick={() => setConfirmOpen(false)}>
              Cancel
            </Button>
            <Button
              variant="destructive"
              onClick={() => {
                onDeleteFolder()
                setConfirmOpen(false)
              }}
            >
              Delete folder
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  )
}

/**
 * Conversation history for the chat page.
 *
 * Two groupings, because they answer different questions: user-made folders
 * answer "which is which" by subject, and the date buckets under `Recents`
 * answer "when". Pinned chats sit above both — a pin is a statement that a chat
 * matters regardless of where it is filed, so it is lifted out of every section
 * rather than repeated in each one.
 */
export function ChatHistory({
  activeId,
  onSelect,
  onNew,
  onOpenTasks,
  onOpenSkills,
  onOpenPlugins,
  pluginNav,
  onOpenPluginPage,
  className,
}: {
  activeId: string | null
  onSelect: (id: string) => void
  onNew: () => void
  /** Opens the scheduled-tasks surface, which lives in chat now. */
  onOpenTasks?: () => void
  /** Opens the skills surface, below the tasks button. */
  onOpenSkills?: () => void
  /** Opens the shared plugin library, below Skills. */
  onOpenPlugins?: () => void
  /** Sidebar entries declared by installed plugins, one page each. */
  pluginNav?: { id: string; label: string; icon: string; page: string }[]
  onOpenPluginPage?: (id: string, page: string) => void
  className?: string
}) {
  /*
   * No search state here any more. Search moved to its own dialog opened from
   * the sidebar header, because a field at the foot of the column competed with
   * the list for height and could only search one scope at a time. The list is
   * always the unfiltered history now.
   */
  const { data: conversations, isLoading, isError } = useConversations("")
  const { data: folders } = useFolders()
  const update = useUpdateConversation()
  const remove = useDeleteConversation()
  const createFolder = useCreateFolder()
  const updateFolder = useUpdateFolder()
  const removeFolder = useDeleteFolder()

  /*
   * Which folders are folded shut, keyed by folder id.
   *
   * A display preference, so it is stored per browser rather than in the
   * database: how much should be folded depends on the window you are in, and a
   * server write on every chevron click would be a lot of traffic for something
   * no other device should inherit.
   */
  const [collapsed, setCollapsed] = useLocalStorage<Record<string, boolean>>(
    "waypoint.quickchat.foldersCollapsed",
    {},
  )
  /*
   * Two display preferences, per browser like the collapsed folders.
   *
   * `sort`: `updated` is what the API returns; `title` is a client-side A-Z, applied inside
   * each section with pinned rows still first. There is no "manual order" because there is
   * no manual-order column - the control offers only what it can actually do.
   *
   * `show`: the two halves of a row's subtitle, individually. Both default on, because that
   * is the information a person uses to tell two chats apart.
   *
   * There is deliberately NO "organize" toggle. Folders ARE the projects, and creating one
   * with "New folder" is the same act as choosing where a chat lives - a mode switch that
   * hid them would be a second way to say what the folder list already says.
   */
  const [sortBy, setSortBy] = useLocalStorage<"updated" | "title">("waypoint.chat.sort", "updated")
  const [show, setShow] = useLocalStorage<{ time: boolean; count: boolean }>(
    "waypoint.chat.show",
    { time: true, count: true },
  )
  const [newFolderOpen, setNewFolderOpen] = useState(false)
  const { pathname } = useLocation()
  const [newFolderName, setNewFolderName] = useState("")

  const all = conversations ?? []
  const folderList = folders ?? []

  const { pinned, byFolder, unfiled } = React.useMemo(() => {
    const known = new Set(folderList.map((f) => f.id))
    const pinnedChats: ConversationSummary[] = []
    const grouped = new Map<string, ConversationSummary[]>()
    const loose: ConversationSummary[] = []

    for (const c of all) {
      if (c.pinned) {
        pinnedChats.push(c)
        continue
      }
      /*
       * A chat whose folder is not in the loaded list is shown as UNFILED rather
       * than dropped. The two lists are separate queries, so there is a window
       * where the conversations have arrived and the folders have not — and a
       * history row that disappears for a moment, or permanently because another
       * tab deleted its folder, reads as data loss. Appearing one section lower
       * until the folders land is the harmless failure.
       */
      if (c.folderId && known.has(c.folderId)) {
        const bucket = grouped.get(c.folderId) ?? []
        bucket.push(c)
        grouped.set(c.folderId, bucket)
      } else {
        loose.push(c)
      }
    }

    return { pinned: pinnedChats, byFolder: grouped, unfiled: loose }
  }, [all, folderList])

  /*
   * One ordered list instead of Today / Yesterday / Previous 7 days / Older.
   *
   * The buckets were a second axis of organisation next to folders, and with folders on
   * top the sidebar read as four headings before the first chat. Every row already carries
   * its own time, and the list is ordered by that time, so the headers were restating the
   * sort. Pinned rows are still lifted - that is a statement about where a chat belongs,
   * not a date.
   */
  const ordered = React.useMemo(() => {
    const bySort = (a: ConversationSummary, b: ConversationSummary) =>
      sortBy === "title"
        ? a.title.localeCompare(b.title)
        : new Date(b.updatedAt).getTime() - new Date(a.updatedAt).getTime()
    return {
      pinned: [...pinned].sort(bySort),
      unfiled: [...unfiled].sort(bySort),
      inFolders: (items: ConversationSummary[]) => [...items].sort(bySort),
    }
  }, [pinned, unfiled, sortBy])

  const handlers: RowHandlers = {
    activeId,
    show,
    folders: folderList,
    onSelect,
    onRename: (id, title) => update.mutate({ id, title }),
    onTogglePin: (id, pinnedFlag) => update.mutate({ id, pinned: pinnedFlag }),
    onMove: (id, folderId) => update.mutate({ id, folderId }),
    onArchive: (id, archived) =>
      update.mutate(
        { id, archived },
        // Archiving the open chat leaves nothing on screen to read; start a fresh one instead.
        { onSuccess: () => { if (archived && id === activeId) onNew() } },
      ),
    onDelete: (id) => remove.mutate(id),
    onShare: (id, title) => shareConversation(id, title),
    onDownload: (id) => downloadConversation(id),
  }

  /**
   * Share, or copy, the whole thread.
   *
   * There is no public URL to hand out - the gateway is not a chat service - so sharing is
   * the CONTENT: the OS share sheet where the browser has one, the clipboard otherwise. Read
   * from the API rather than from `messages`, because the sidebar does not hold transcripts.
   */
  const shareConversation = async (id: string, title: string) => {
    try {
      const detail = await api.get(`/conversations/${id}`).then((r) => r.data.data)
      const text = transcriptToText(detail)
      const nav = navigator as Navigator & { share?: (data: ShareData) => Promise<void> }
      if (nav.share) {
        await nav.share({ title, text })
        return
      }
      await navigator.clipboard.writeText(text)
      toast.success("Chat copied")
    } catch (err: any) {
      // A dismissed share sheet is not a failure worth a toast.
      if (err?.name === "AbortError") return
      toast.error(apiErrorMessage(err, "Could not share this chat."))
    }
  }

  /**
   * Download the transcript.
   *
   * The API owns the format (Markdown by default, JSON on request) so an export script and
   * this button cannot disagree about what a conversation is.
   */
  const downloadConversation = async (id: string) => {
    try {
      const res = await api.get(`/conversations/${id}/export`, { responseType: "blob" })
      const url = URL.createObjectURL(res.data as Blob)
      const link = document.createElement("a")
      link.href = url
      link.download = `${(res.headers["content-disposition"] ?? "").match(/filename="([^"]+)"/)?.[1] ?? "conversation.md"}`
      document.body.appendChild(link)
      link.click()
      link.remove()
      // Revoked on the next tick: revoking synchronously can cancel the download in Safari.
      setTimeout(() => URL.revokeObjectURL(url), 0)
    } catch (err: any) {
      toast.error(apiErrorMessage(err, "Could not download this chat."))
    }
  }

  const submitFolder = () => {
    const name = newFolderName.trim()
    // An empty name is a cancel, not an error: the user opened the input and
    // changed their mind, and a toast for that would be noise.
    if (!name) {
      setNewFolderOpen(false)
      return
    }
    createFolder.mutate(name, {
      onSuccess: () => {
        setNewFolderName("")
        setNewFolderOpen(false)
      },
      onError: (err) => toast.error(apiErrorMessage(err, "Could not create the folder.")),
    })
  }

  // "Nothing here" has to account for folders too: a user who has folders but no
  // chats yet must still see their folders rather than an empty-state message.
  const nothingAtAll = all.length === 0 && folderList.length === 0

  return (
    <div className={cn("@container/history flex min-h-0 flex-1 flex-col", className)}>
      {/*
        No "History" heading on the toolbar row. The sections below name
        themselves (folders by the user, "Recents" for the rest), so the label only
        repeated what the sidebar already is while taking width from the
        controls that need it.

        Search is not here either: it is a dialog opened from the sidebar header,
        so this column holds only the two actions and the list.
      */}
      <div className="flex items-center gap-1 px-1 pb-2">
        {/*
          The primary action reads first and the two share the row evenly: a chat
          is what this page is for, but a folder is one click away and no longer
          has to hide its label behind a glyph to make space for a search field.
        */}
        <Button className="min-w-0 flex-1 gap-1.5" onClick={onNew}>
          <Plus />
          <span className="truncate">New chat</span>
        </Button>
        <Button
          variant="ghost"
          className="min-w-0 flex-1 gap-1 px-2 text-xs"
          onClick={() => setNewFolderOpen((v) => !v)}
          aria-expanded={newFolderOpen}
          title="Group chats into a folder of your own"
        >
          <FolderPlus />
          <span className="truncate">New folder</span>
        </Button>
      </div>

      {/*
        The assistant surfaces, as their own nav block.

        Scheduled tasks and Skills moved here from the console nav: they are
        things you reach for while working in a conversation ("run this on a
        schedule", "teach it this"), so they belong beside the list rather than
        in a different shell. They keep the console's own row design -
        `SidebarMenuButton`, icon plus label, one full-width row each - so the
        two shells read as the same product instead of inventing a compact
        variant for this column.
      */}
      {(onOpenTasks || onOpenSkills || onOpenPlugins || pluginNav?.length) && (
        <SidebarMenu className="px-1 pb-2">
          {onOpenTasks && (
            <SidebarMenuItem>
              <SidebarMenuButton
                onClick={onOpenTasks}
                isActive={pathname.startsWith("/tasks")}
                tooltip="Scheduled tasks"
              >
                <CalendarClock />
                <span>Scheduled tasks</span>
              </SidebarMenuButton>
            </SidebarMenuItem>
          )}
          {onOpenSkills && (
            <SidebarMenuItem>
              <SidebarMenuButton
                onClick={onOpenSkills}
                isActive={pathname.startsWith("/skills")}
                tooltip="Skills"
              >
                <BookOpen />
                <span>Skills</span>
              </SidebarMenuButton>
            </SidebarMenuItem>
          )}
          {onOpenPlugins && (
            <SidebarMenuItem>
              <SidebarMenuButton
                onClick={onOpenPlugins}
                isActive={pathname.startsWith("/plugins")}
                tooltip="Plugins"
              >
                <Puzzle />
                <span>Plugins</span>
              </SidebarMenuButton>
            </SidebarMenuItem>
          )}
          {pluginNav?.map((item) => (
            <SidebarMenuItem key={`${item.id}:${item.page}`}>
              <SidebarMenuButton
                onClick={() => onOpenPluginPage?.(item.id, item.page)}
                isActive={pathname === `/plugins/${item.id}/${item.page}`}
                tooltip={item.label}
              >
                <PluginIcon name={item.icon} className="size-4" />
                <span>{item.label}</span>
              </SidebarMenuButton>
            </SidebarMenuItem>
          ))}

        </SidebarMenu>
      )}

      {newFolderOpen && (
        <div className="flex items-center gap-1 px-1 pb-2">
          <Input
            autoFocus
            value={newFolderName}
            onChange={(e) => setNewFolderName(e.target.value)}
            placeholder="Folder name"
            className="text-xs"
            onKeyDown={(e) => {
              if (e.key === "Enter") submitFolder()
              if (e.key === "Escape") {
                setNewFolderOpen(false)
                setNewFolderName("")
              }
            }}
          />
          <Button
            size="icon"
            variant="ghost"
            onClick={submitFolder}
            disabled={createFolder.isPending}
          >
            <Check className="size-3.5" />
            <span className="sr-only">Create folder</span>
          </Button>
        </div>
      )}

      {/*
        One scroller for the whole list, with sticky section headers. A scroller per
        section would give each its own scrollbar and break the single continuous
        reading order.
      */}
      {/*
        `viewportClassName="rounded-none"` is what stops the first header being cut.
        `ScrollArea`'s viewport carries `rounded-[inherit]`, so at the top of the scroll a
        sticky `top-0` header was clipped by the corner radius - the "Projects" row lost its
        upper pixels while every other header below it looked fine.
      */}
      <ScrollArea className="min-h-0 flex-1" viewportClassName="rounded-none">
        <div className="pb-2">
        {isLoading ? (
          <div className="space-y-0.5 px-1">
            {Array.from({ length: 8 }).map((_, i) => (
              <Skeleton key={i} className="h-8 w-full rounded-md" />
            ))}
          </div>
        ) : isError ? (
          <HistoryNotice>Could not load history.</HistoryNotice>
        ) : nothingAtAll ? (
          <HistoryNotice>No conversations yet. Your chats will appear here.</HistoryNotice>
        ) : (
          <>
            {ordered.pinned.length > 0 && (
              <div className="mb-1">
                <SectionHeader label="Pinned" count={ordered.pinned.length} />
                <ChatRowList items={ordered.pinned} handlers={handlers} />
              </div>
            )}

            {/*
              Projects above Recents.
              
              Folders ARE the projects - there is no second concept - so this is one
              heading over the folder sections rather than a subsection per folder at the
              top level. The `+` opens the same name input as "New folder" in the toolbar:
              one way to create a project, in the place a reader looks for it.
            */}
            <div className="mb-1">
              <SectionHeader
                label="Projects"
                count={folderList.length}
                collapsible
                // The same heading treatment as "Recents": these are the two sections a
                // reader scans, so they must not look like one heading and one row.
                prominent
                collapsed={!!collapsed[PROJECTS_KEY]}
                onToggleCollapsed={() =>
                  setCollapsed((prev) => ({ ...prev, [PROJECTS_KEY]: !prev[PROJECTS_KEY] }))
                }
                menu={
                  <Button
                    size="icon-xs"
                    variant="ghost"
                    onClick={() => setNewFolderOpen(true)}
                    title="New project"
                  >
                    <Plus className="size-3.5" />
                    <span className="sr-only">New project</span>
                  </Button>
                }
              />
              {!collapsed[PROJECTS_KEY] &&
                (folderList.length === 0 ? (
                  <HistoryNotice className="py-1.5">No projects yet.</HistoryNotice>
                ) : null)}
            </div>

            {!collapsed[PROJECTS_KEY] && folderList.map((folder) => (
                <FolderSection
                  key={folder.id}
                  folder={folder}
                  items={ordered.inFolders(byFolder.get(folder.id) ?? [])}
                  collapsed={!!collapsed[folder.id]}
                  onToggleCollapsed={() =>
                    setCollapsed((prev) => ({ ...prev, [folder.id]: !prev[folder.id] }))
                  }
                  onRenameFolder={(name) =>
                    updateFolder.mutate(
                      { id: folder.id, name },
                      { onError: (err) => toast.error(apiErrorMessage(err, "Could not rename the folder.")) },
                    )
                  }
                  onDeleteFolder={() =>
                    removeFolder.mutate(folder.id, {
                      onError: (err) => toast.error(apiErrorMessage(err, "Could not delete the folder.")),
                    })
                  }
                  handlers={handlers}
                />
              ))}

            {ordered.unfiled.length > 0 && (
              <div className="mb-1">
                {/*
                  "Recents" is the section that holds the conversations, so it reads as the
                  heading: larger, with its chevron AFTER the label, and with the list
                  options (sort and which subtitle halves to show) beside it. The date buckets it used to head are gone - every row
                  carries its own time and the list is ordered by it.
                */}
                <SectionHeader
                  label="Recents"
                  count={ordered.unfiled.length}
                  collapsible
                  prominent
                  collapsed={!!collapsed[UNFILED_KEY]}
                  onToggleCollapsed={() =>
                    setCollapsed((prev) => ({ ...prev, [UNFILED_KEY]: !prev[UNFILED_KEY] }))
                  }
                  menu={
                    <DropdownMenu>
                      <DropdownMenuTrigger
                        render={<Button size="icon-xs" variant="ghost" />}
                      >
                        <SlidersHorizontal className="size-3.5" />
                        <span className="sr-only">List options</span>
                      </DropdownMenuTrigger>
                      <DropdownMenuContent align="end" className="w-52">
                        {/*
                          Three submenus, and every option in them does something: a
                          "manual order" or an "archive" here would be a control with no
                          reader, which is the bug class this repo keeps finding.
                        */}
                        <DropdownMenuSub>
                          <DropdownMenuSubTrigger>
                            <ArrowUpDown className="me-2 size-3.5" />
                            Sort by
                          </DropdownMenuSubTrigger>
                          <DropdownMenuSubContent>
                            <DropdownMenuItem onClick={() => setSortBy("updated")}>
                              {sortBy === "updated" ? (
                                <Check className="me-2 size-3.5" />
                              ) : (
                                <CalendarClock className="me-2 size-3.5" />
                              )}
                              Last updated
                            </DropdownMenuItem>
                            <DropdownMenuItem onClick={() => setSortBy("title")}>
                              {sortBy === "title" ? (
                                <Check className="me-2 size-3.5" />
                              ) : (
                                <ArrowUpDown className="me-2 size-3.5" />
                              )}
                              Title (A-Z)
                            </DropdownMenuItem>
                          </DropdownMenuSubContent>
                        </DropdownMenuSub>

                        <DropdownMenuSub>
                          <DropdownMenuSubTrigger>
                            <Eye className="me-2 size-3.5" />
                            Show
                          </DropdownMenuSubTrigger>
                          <DropdownMenuSubContent>
                            <DropdownMenuCheckboxItem
                              checked={show.time}
                              onCheckedChange={(checked: boolean) => setShow({ ...show, time: checked })}
                            >
                              Timestamps
                            </DropdownMenuCheckboxItem>
                            <DropdownMenuCheckboxItem
                              checked={show.count}
                              onCheckedChange={(checked: boolean) => setShow({ ...show, count: checked })}
                            >
                              Message counts
                            </DropdownMenuCheckboxItem>
                          </DropdownMenuSubContent>
                        </DropdownMenuSub>
                      </DropdownMenuContent>
                    </DropdownMenu>
                  }
                />

                {!collapsed[UNFILED_KEY] && (
                  <ChatRowList items={ordered.unfiled} handlers={handlers} />
                )}
              </div>
            )}

          </>
        )}
        </div>
      </ScrollArea>
    </div>
  )
}

