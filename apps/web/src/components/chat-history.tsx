import * as React from "react"
import { useState } from "react"
import {
  Check,
  ChevronDown,
  Folder,
  FolderPlus,
  MessageSquare,
  MoreHorizontal,
  Pencil,
  Pin,
  PinOff,
  Plus,
  Search,
  Trash2,
  X,
} from "lucide-react"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Skeleton } from "@/components/ui/skeleton"
import {
  DropdownMenu,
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
  nested = false,
}: {
  label: string
  count: number
  collapsible?: boolean
  collapsed?: boolean
  onToggleCollapsed?: () => void
  menu?: React.ReactNode
  /**
   * The date buckets live inside "Recents", so they stick one header-height
   * lower. Two sticky headers at `top-0` would paint over each other, and a
   * sub-label that does not stick slides under the header it belongs to.
   */
  nested?: boolean
}) {
  const body = (
    <>
      <span className={SECTION_LABEL_CLASS}>{label}</span>
      <span className={cn(META_CLASS, "ms-auto ps-2")}>{count}</span>
    </>
  )

  return (
    <div className={cn(SECTION_HEADER_CLASS, "group/section", nested && "top-8 z-10")}>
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
          <ChevronDown
            className={cn(
              "size-3.5 shrink-0 text-muted-foreground transition-transform",
              collapsed && "-rotate-90",
            )}
          />
          {body}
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
 * Bucket a conversation by how long ago it was last used.
 *
 * "Today" is decided by CALENDAR DAY, not by "within 24 hours": a conversation
 * from 11pm last night reads as yesterday to a person even though it is only a
 * few hours old, and a rolling window would put it under Today.
 *
 * The boundaries are computed once per render from a single `now`, so a list
 * spanning midnight cannot show two different ideas of "today".
 */
export function groupConversations(items: ConversationSummary[]): { label: string; items: ConversationSummary[] }[] {
  const now = new Date()
  const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate())
  const startOfYesterday = new Date(startOfToday)
  startOfYesterday.setDate(startOfYesterday.getDate() - 1)
  const startOfWeek = new Date(startOfToday)
  startOfWeek.setDate(startOfWeek.getDate() - 7)
  const startOfMonth = new Date(startOfToday)
  startOfMonth.setDate(startOfMonth.getDate() - 30)

  const buckets: { label: string; match: (d: Date) => boolean }[] = [
    { label: "Today", match: (d) => d >= startOfToday },
    { label: "Yesterday", match: (d) => d >= startOfYesterday && d < startOfToday },
    { label: "Previous 7 days", match: (d) => d >= startOfWeek && d < startOfYesterday },
    { label: "Previous 30 days", match: (d) => d >= startOfMonth && d < startOfWeek },
    { label: "Older", match: () => true },
  ]

  /*
   * Pinned items are lifted into their own group at the top.
   *
   * They are removed from the date groups rather than duplicated: seeing the same
   * conversation twice in one list reads as a bug, and the pin is a statement
   * about where it belongs.
   */
  const pinned = items.filter((c) => c.pinned)
  const rest = items.filter((c) => !c.pinned)

  const groups: { label: string; items: ConversationSummary[] }[] = []
  if (pinned.length) groups.push({ label: "Pinned", items: pinned })

  /*
   * Each conversation goes into exactly ONE bucket.
   *
   * `claimed` tracks what earlier buckets took, and "Older" receives only the
   * remainder. It must not be `match: () => true` over the whole list: "Older" is
   * last, so it would re-match every conversation the earlier buckets already
   * placed and render each one twice — which is exactly what it did. The `pinned`
   * split above avoids the same mistake for a different reason, and having the
   * guard in one place rather than two is why this now happens here.
   */
  const claimed = new Set<string>()

  for (const bucket of buckets) {
    const matched = rest.filter(
      (c) => !claimed.has(c.id) && bucket.match(new Date(c.updatedAt)),
    )
    if (matched.length) {
      matched.forEach((c) => claimed.add(c.id))
      groups.push({ label: bucket.label, items: matched })
    }
  }
  return groups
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
  onSelect,
  onRename,
  onTogglePin,
  onDelete,
  folders,
  onMove,
}: {
  conversation: ConversationSummary
  active: boolean
  onSelect: () => void
  onRename: (title: string) => void
  onTogglePin: () => void
  onDelete: () => void
  /** Folders this chat can be moved into. */
  folders: ConversationFolder[]
  /** `null` files it under Recents. */
  onMove: (folderId: string | null) => void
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
          "group/row flex items-center gap-2 rounded-lg px-2 py-1.5 transition-colors",
          active ? "bg-accent text-foreground" : "hover:bg-accent/50",
        )}
      >
        <button
          type="button"
          onClick={onSelect}
          className="flex min-w-0 flex-1 items-center gap-2.5 text-start"
          title={conversation.title}
        >
          {/*
            A rounded tile, not a bare glyph. At this size the tile is what
            makes a row scannable: the eye lands on the shape first and the
            title second, which is how every chat app the user pointed at
            reads. Pinned chats take the filled middle for the same reason —
            a pinned row should be distinguishable without reading its text.
          */}
          <span
            className={cn(
              "grid size-8 shrink-0 place-items-center rounded-lg border border-border/60 bg-background/40 text-muted-foreground transition-colors",
              active && "border-border bg-background text-foreground",
            )}
          >
            {conversation.pinned ? (
              <Pin className="size-3.5" />
            ) : (
              <MessageSquare className="size-3.5" />
            )}
          </span>
          {/*
            Two lines: the title carries the row, and the second line is the
            turn count and age. The transcript itself is deliberately NOT
            previewed — the list endpoint returns no message text (only a
            search snippet), so a real excerpt would cost one request per row.
          */}
          <span className="flex min-w-0 flex-1 flex-col gap-0.5">
            <span className="truncate text-xs font-medium leading-snug">
              {conversation.title}
            </span>
            <span className="truncate text-[11px] leading-snug text-muted-foreground/70">
              {formatRowDate(conversation.updatedAt)}
              <span className="px-1 text-muted-foreground/40">·</span>
              {conversation.messageCount} message
              {conversation.messageCount === 1 ? "" : "s"}
            </span>
          </span>
        </button>
        {/*
          The options button takes the row's right edge on hover or focus.
          The age used to sit here and fade out to make room for it; now that
          the subtitle carries the age, the column is free and the button can
          simply appear without displacing anything.
        */}
        {/*
          The menu stays visible while open, and appears on hover or when focus
          is anywhere in the row. Hiding it on hover alone would make it
          unreachable by keyboard, and the row's own focus state keeps it up.
        */}
        <DropdownMenu open={menuOpen} onOpenChange={setMenuOpen}>
          <DropdownMenuTrigger
            render={
              <Button
                size="icon-xs"
                variant="ghost"
                className={cn(
                  MENU_BUTTON_CLASS,
                  "opacity-0 group-hover/row:opacity-100 group-focus-within/row:opacity-100",
                  menuOpen && "opacity-100",
                )}
              />
            }
          >
            <MoreHorizontal className="size-3.5" />
            <span className="sr-only">Conversation options</span>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end">
            <DropdownMenuItem onClick={() => setEditing(conversation.title)}>
              <Pencil className="me-2 size-3.5" />
              Rename
            </DropdownMenuItem>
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
  folders: ConversationFolder[]
  onSelect: (id: string) => void
  onRename: (id: string, title: string) => void
  onTogglePin: (id: string, pinned: boolean) => void
  onMove: (id: string, folderId: string | null) => void
  onDelete: (id: string) => void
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
          folders={handlers.folders}
          onSelect={() => handlers.onSelect(c.id)}
          onRename={(title) => handlers.onRename(c.id, title)}
          onTogglePin={() => handlers.onTogglePin(c.id, !c.pinned)}
          onMove={(folderId) => handlers.onMove(c.id, folderId)}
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
  className,
}: {
  activeId: string | null
  onSelect: (id: string) => void
  onNew: () => void
  className?: string
}) {
  /*
   * Search runs on the server (T3-6). The loaded list holds the 200 most recent chats, so a
   * client-side filter would look like it worked and then fail on exactly the old thread
   * that searching exists to reach.
   */
  const [search, setSearch] = useState("")
  const searching = search.trim().length > 0
  const { data: conversations, isLoading, isError } = useConversations(search)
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
  const [newFolderOpen, setNewFolderOpen] = useState(false)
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

  // The date buckets, over what is left. `groupConversations` also lifts pinned
  // chats, but they were removed above so its Pinned group cannot appear.
  const groups = React.useMemo(() => groupConversations(unfiled), [unfiled])

  const handlers: RowHandlers = {
    activeId,
    folders: folderList,
    onSelect,
    onRename: (id, title) => update.mutate({ id, title }),
    onTogglePin: (id, pinnedFlag) => update.mutate({ id, pinned: pinnedFlag }),
    onMove: (id, folderId) => update.mutate({ id, folderId }),
    onDelete: (id) => remove.mutate(id),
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

        Search used to live here too. It moved to the bottom of the column, where
        every reference the user pointed at keeps it: search is a thing you reach
        for once you have scanned the list and failed, so it belongs at the far end
        of that scan rather than competing with "New chat" for the first row. The
        toolbar now holds only the two actions, which is why they can both be the
        full width of the column instead of sharing it with a field.
      */}
      <div className="flex items-center gap-1 px-1 pb-2">
        {/*
          The primary action reads first and the two share the row evenly: a chat
          is what this page is for, but a folder is one click away and no longer
          has to hide its label behind a glyph to make space for a search field.
        */}
        <Button
          variant="secondary"
          className="min-w-0 flex-1 gap-1 px-2 text-xs"
          onClick={onNew}
        >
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
      <div className="min-h-0 flex-1 overflow-y-auto pb-2">
        {isLoading ? (
          <div className="space-y-0.5 px-1">
            {Array.from({ length: 8 }).map((_, i) => (
              <Skeleton key={i} className="h-8 w-full rounded-md" />
            ))}
          </div>
        ) : isError ? (
          <HistoryNotice>Could not load history.</HistoryNotice>
        ) : searching ? (
          /*
           * Search results are a FLAT list, not the folder and date sections: a result is
           * an answer to "where is the chat where we said that", and re-grouping it by
           * folder and date buries it in the structure the user is searching to escape.
           *
           * Each row says WHY it matched. A message match shows the surrounding text,
           * because "matched in a message" without the message is not something anyone can
           * act on, and a title match says so rather than showing an unrelated snippet.
           */
          conversations && conversations.length > 0 ? (
            <div className="space-y-0.5 px-1">
              {conversations.map((item) => (
                <button
                  key={item.id}
                  type="button"
                  onClick={() => onSelect(item.id)}
                  className={cn(
                    "block w-full rounded-md px-2 py-1.5 text-left transition-colors hover:bg-accent/50",
                    item.id === activeId && "bg-accent text-foreground",
                  )}
                >
                  <span className="flex items-center gap-1.5">
                    <span className="truncate text-xs font-medium">{item.title}</span>
                    <Badge variant="secondary" className="shrink-0 px-1 py-0 text-[10px] font-normal">
                      {item.matchedIn === "title" ? "title" : "message"}
                    </Badge>
                  </span>
                  {item.snippet ? (
                    <span className="mt-0.5 line-clamp-2 block text-[11px] text-muted-foreground">
                      {item.snippet}
                    </span>
                  ) : null}
                </button>
              ))}
            </div>
          ) : (
            <HistoryNotice>
              No chats match &ldquo;{search.trim()}&rdquo;. Titles and message text are both
              searched.
            </HistoryNotice>
          )
        ) : nothingAtAll ? (
          <HistoryNotice>No conversations yet. Your chats will appear here.</HistoryNotice>
        ) : (
          <>
            {pinned.length > 0 && (
              <div className="mb-1">
                <SectionHeader label="Pinned" count={pinned.length} />
                <ChatRowList items={pinned} handlers={handlers} />
              </div>
            )}

            {folderList.map((folder) => (
              <FolderSection
                key={folder.id}
                folder={folder}
                items={byFolder.get(folder.id) ?? []}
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

            {groups.length > 0 && (
              <div className="mb-1">
                {/*
                  "Recents" is a real, sticky section header, not a caption above
                  the first date bucket. As a non-sticky label it slid under the
                  sticky date header the moment the list scrolled, so the section
                  read as if it had no name at all.
                */}
                <SectionHeader
                  label="Recents"
                  count={unfiled.length}
                  collapsible
                  collapsed={!!collapsed[UNFILED_KEY]}
                  onToggleCollapsed={() =>
                    setCollapsed((prev) => ({ ...prev, [UNFILED_KEY]: !prev[UNFILED_KEY] }))
                  }
                />

                {!collapsed[UNFILED_KEY] &&
                  groups.map((group) => (
                    <div key={group.label}>
                      {/*
                        The same header as everything above it, one header-height
                        lower: it belongs to "Recents", and two sticky headers at
                        `top-0` would paint over each other as a bucket ends.
                        Sticking rather than scrolling is what keeps the day you
                        are looking at on screen through a long bucket.
                      */}
                      <SectionHeader label={group.label} count={group.items.length} nested />
                      <ChatRowList items={group.items} handlers={handlers} />
                    </div>
                  ))}
              </div>
            )}
          </>
        )}
      </div>

      {/*
        Search, pinned to the bottom of the column.

        A pill rather than a full-width field with a leading icon: the rounded
        shape reads as a control you pick up, and it sits above the footer so the
        list keeps every remaining pixel of height. The clear button only exists
        while there is something to clear, so the resting state is one quiet
        object rather than two.
      */}
      <div className="px-2 pb-2 pt-2">
        <div className="flex items-center gap-1 rounded-full border border-border/60 bg-background/40 px-3 focus-within:border-border focus-within:bg-background">
          <Search className="pointer-events-none size-3.5 shrink-0 text-muted-foreground" />
          <Input
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="Search chats"
            aria-label="Search conversations by title or message"
            className="h-8 border-0 bg-transparent px-1 text-xs shadow-none focus-visible:ring-0 dark:bg-transparent"
          />
          {searching && (
            <button
              type="button"
              onClick={() => setSearch("")}
              className="shrink-0 rounded-full p-0.5 text-muted-foreground transition-colors hover:text-foreground"
              aria-label="Clear the search"
            >
              <X className="size-3.5" />
            </button>
          )}
        </div>
      </div>
    </div>
  )
}

