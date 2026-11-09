import { useState, useEffect, useMemo, useRef, memo } from "react"
import { useAccounts } from "@/hooks/useApi"
import { buildCitationIndex, primaryCitation, type CitationIndex } from "@/lib/citations"
import { Button } from "@/components/ui/button"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuShortcut,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import { ConversationSettings } from "@/components/conversation-settings"
import { Skeleton } from "@/components/ui/skeleton"
import { Badge } from "@/components/ui/badge"
import { Bubble, BubbleContent } from "@/components/ui/bubble"
import { Brain, ChevronDown } from "lucide-react"
import {
  MessageScrollerProvider,
  MessageScroller,
  MessageScrollerViewport,
  MessageScrollerContent,
  MessageScrollerItem,
  MessageScrollerButton,
} from "@/components/ui/message-scroller"
import { useMessageScroller, useMessageScrollerVisibility } from "@shadcn/react/message-scroller"
import { HoverCard, HoverCardContent, HoverCardTrigger } from "@/components/ui/hover-card"
import {
  Combobox,
  ComboboxContent,
  ComboboxEmpty,
  ComboboxInput,
  ComboboxItem,
  ComboboxList,
  useComboboxAnchor,
} from "@/components/ui/combobox"
import {
  Send,
  User,
  Zap,
  Wrench,
  Globe,
  SquareTerminal,
  Paperclip,
  Plus,
  X,
  Slash,
  BookMarked,
  MessageSquarePlus,
  Settings2,
  History as HistoryIcon,
  Copy,
  Check,
  ThumbsUp,
  ThumbsDown,
  RotateCcw,
  Share2,
} from "lucide-react"
import { Spinner } from "@/components/ui/spinner"
import { Avatar, AvatarFallback } from "@/components/ui/avatar"
import {
  Message,
  MessageAvatar,
  MessageContent,
  MessageFooter,
  MessageHeader,
} from "@/components/ui/message"
import {
  Trace,
  TraceCollapsible,
  TraceCollapsibleContent,
  TraceCollapsibleTrigger,
  TraceDescription,
  TraceIcon,
  TraceLine,
  TraceTitle,
} from "@/components/ui/trace"
import { CodeBlock, CodeBlockContent } from "@/components/ui/code-block"
import {
  InputGroup,
  InputGroupAddon,
  InputGroupButton,
  InputGroupText,
  InputGroupTextarea,
} from "@/components/ui/input-group"
import { providerLabels, providerLogos, toUrlName } from "./Providers"
import { Markdown } from "@/components/markdown"
import { useLocalStorage, usePersistedFlag } from "@/hooks/use-local-storage"
import {
  useAppendMessages,
  useConversation,
  useCreateConversation,
  useCreatePrompt,
  useSavedPrompts,
  useUpdateConversation,
  type OutgoingMessage,
} from "@/hooks/useConversations"
import { useConversationSelection, setActiveConversation } from "@/lib/conversation-selection"
import { useSidebar } from "@/components/ui/sidebar"
import { cn } from "@/lib/utils"
import api from "@/lib/api"
import { toast } from "@/lib/notify"

/**
 * One item in an assistant turn, in the order it happened.
 *
 * An assistant reply is NOT one block of text. The model thinks, may answer,
 * calls a tool, thinks again, then answers again — and each of those is a
 * distinct thing the reader wants to see separately. Modelling the turn as a
 * single bubble with reasoning and tool runs bolted inside it made a tool call
 * look like part of the answer and gave every tool call one shared collapse.
 *
 * Segments keep the order, and each renders — and collapses — on its own.
 */
type Segment =
  | {
      kind: "thought"
      /** Stable across renders; also the React key. */
      key: string
      text: string
      /** Frozen when the thought closes, so the header stops counting. */
      durationMs?: number
      /** Still receiving tokens — drives the shimmer. */
      live?: boolean
    }
  | {
      kind: "tool"
      key: string
      name: string
      /** Raw JSON as the model emitted it. */
      args: string
      /** Provider call id — matches a result frame to the request that opened it. */
      callId?: string
      /** Call index, used before an id has streamed in. */
      callIndex?: number
      /** Undefined until the gateway reports a result. */
      ok?: boolean
      content?: string
    }
  | { kind: "text"; key: string; text: string }

interface Message {
  id: string
  role: "user" | "assistant"
  /** User messages only: exactly what they typed. Assistant turns use `segments`. */
  content: string
  createdAt: number
  /** Assistant only — the ordered thought / tool / text sequence. */
  segments?: Segment[]
  provider?: string
  model?: string
  tokens?: number
  latency?: number
  /** Output tokens only, so TPS is not flattered by a long prompt. */
  outputTokens?: number
  /** Output tokens per second over the whole request. */
  tps?: number
  /** Time to first visible token, in ms. */
  ttftMs?: number
}

let nextId = 0
const newId = () => `msg-${++nextId}`

/**
 * A file staged for the next message.
 *
 * `data` is base64 with no data-URL prefix, matching what the API expects. The
 * bytes are read once at pick time rather than at send time, so the size check
 * and the preview happen while the user is still looking at the control — not as
 * a surprise failure after they hit Send.
 */
interface PendingFile {
  id: string
  name: string
  size: number
  data: string
}

/**
 * Mirror of the server's per-file ceiling (`MAX_ATTACHMENT_BYTES`).
 *
 * Checked client-side so an oversized file is refused immediately with a clear
 * message, instead of after uploading megabytes that the API then rejects. The
 * server check remains authoritative — this is courtesy, not security.
 */
const MAX_FILE_BYTES = 20 * 1024 * 1024

/** One line of "what is this file and how big is it", for the chip. */
function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KB`
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`
}

/**
 * Slash commands.
 *
 * Each one is handled locally in the composer rather than sent to the model:
 * these are controls, and a command that reached the model would be answered as
 * text rather than performed. `run` receives the page's own helpers, so a
 * command cannot do anything the UI does not already expose.
 */
interface SlashCommand {
  name: string
  description: string
}

const SLASH_COMMANDS: SlashCommand[] = [
  { name: "help", description: "Show the available commands" },
  { name: "new", description: "Start a new conversation" },
  { name: "clear", description: "Clear the messages in this view" },
  { name: "settings", description: "Open conversation settings" },
  { name: "history", description: "Toggle the history sidebar" },
  { name: "model", description: "Focus the model picker" },
]

/**
 * What is planned next.
 *
 * Kept in the `/help` overlay rather than the `+` menu: that menu is now a set of
 * working controls, and mixing live actions with inert ones in one list is how a
 * working item gets mistaken for a broken one. Listing the roadmap here keeps it
 * visible without implying any of it is clickable.
 *
 * Each entry is a real gap in the current feature set rather than a wish list:
 *  - **Edit / regenerate** — the transcript is append-only today.
 *  - **Prompt variables** — saved prompts paste verbatim, so one prompt cannot
 *    serve several cases.
 *  - **Branching** — regenerating from an earlier turn needs a tree; the flat
 *    `conversation_messages` table deliberately does not model one yet.
 *  - **Search history** — the sidebar groups by date but cannot find a thread by
 *    its content.
 *  - **Sharing** — conversations are strictly owner-scoped, so there is no way to
 *    hand one to a colleague.
 *  - **Compare models** — one prompt to several models side by side.
 *  - **Export** — download a transcript as Markdown or JSON.
 *  - **Model-written titles** — titles are the first 60 chars of the opening
 *    message; a summary would read better.
 */
const COMING_SOON: { title: string; description: string }[] = [
  { title: "Edit and regenerate", description: "Change an earlier message, or re-run the last reply" },
  { title: "Prompt variables", description: "One saved prompt with placeholders for many cases" },
  { title: "Conversation branching", description: "Explore another direction without losing the first" },
  { title: "Search history", description: "Find an old conversation by what was said in it" },
  { title: "Share a conversation", description: "Hand a thread to a colleague with a link" },
  { title: "Compare models", description: "Send one prompt to several models side by side" },
  { title: "Export transcripts", description: "Download a conversation as Markdown or JSON" },
  { title: "Model-written titles", description: "Summarise the thread instead of truncating the first line" },
]

/** Which command (if any) the composer text is currently invoking. */
function parseSlash(input: string): { name: string; rest: string } | null {
  // Only at the very start: a "/" mid-sentence is just a slash.
  const match = input.match(/^\/(\S*)\s?([\s\S]*)$/)
  if (!match) return null
  return { name: match[1].toLowerCase(), rest: match[2] }
}

/** Read a File into base64, stripping the data-URL prefix. */
function readAsBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onerror = () => reject(new Error(`Could not read "${file.name}".`))
    reader.onload = () => {
      const result = String(reader.result ?? "")
      // "data:<mime>;base64,<payload>" → "<payload>"
      const comma = result.indexOf(",")
      resolve(comma >= 0 ? result.slice(comma + 1) : result)
    }
    reader.readAsDataURL(file)
  })
}

const PREVIEW_LENGTH = 180

/**
 * Output tokens per second.
 *
 * `outputTokens / (latencyMs/1000)` — an average over the WHOLE request, matching
 * the dashboard's Request Log exactly. It deliberately does NOT divide by the
 * post-first-token window: visible text arrives in a burst after a model's silent
 * reasoning phase, so that window can be tens of milliseconds and produced a
 * nonsensical ~1857 tok/s before it was corrected. Time-to-first-token is
 * reported separately instead.
 *
 * Returns undefined rather than 0 so a missing value renders as "-", not as a
 * real measurement of zero.
 */
function tokensPerSecond(outputTokens: number | undefined, latencyMs: number): number | undefined {
  if (!outputTokens || outputTokens <= 0 || latencyMs <= 0) return undefined
  return outputTokens / (latencyMs / 1000)
}

/**
 * Helper: append text to the turn's LAST text segment, or start a new one.
 *
 * Starting a new segment when the last one is not text is what keeps a
 * post-tool answer separate from a pre-tool one — the model's final reply does
 * not get appended to whatever it said before calling a tool.
 */
function appendText(segments: Segment[], text: string): Segment[] {
  const last = segments[segments.length - 1]
  if (last?.kind === "text") {
    return [...segments.slice(0, -1), { ...last, text: last.text + text }]
  }
  return [...segments, { kind: "text", key: `t${++nextId}`, text }]
}

/**
 * The user's own message: verbatim, never markdown-reinterpreted.
 *
 * The ai-elements Message pattern puts the user's text in a muted Bubble (the
 * docs' own example: `Bubble align="end" variant="muted"`), not a primary one.
 * The bubble is the only surface either side gets; the assistant answer is
 * plain text in the content column.
 */
function UserBubble({ msg }: { msg: Message }) {
  return (
    <Bubble align="end" variant="muted">
      <BubbleContent className="whitespace-pre-line">{msg.content}</BubbleContent>
    </Bubble>
  )
}

/**
 * The model's reasoning, as a Trace row (the Reasoning ai-element).
 *
 * Each row owns its collapse state, so expanding one never expands another —
 * that was the whole reason the previous version was a component rather than a
 * mapped list inside a single `<Collapsible>`. Closed by default, live or not:
 * the label announces that the model thought (and for how long) while the text
 * stays one click away, and nothing expands itself as a new turn arrives, which
 * is what made a long transcript jump.
 */
function ThoughtRow({ seg }: { seg: Extract<Segment, { kind: "thought" }> }) {
  return (
    <TraceCollapsible>
      <TraceCollapsibleTrigger>
        <TraceLine status={seg.live ? "running" : "pending"}>
          <TraceIcon>
            <Brain className="size-3.5" />
          </TraceIcon>
          <TraceTitle>{seg.live ? "Thinking…" : "Thought"}</TraceTitle>
          {seg.durationMs ? (
            <TraceDescription>{(seg.durationMs / 1000).toFixed(1)}s</TraceDescription>
          ) : null}
        </TraceLine>
      </TraceCollapsibleTrigger>
      <TraceCollapsibleContent>
        {/*
          `whitespace-pre-wrap`: reasoning is raw tokens with no markdown contract,
          and models emit numbered asides and stray indentation that markdown would
          reflow into something they did not write.
        */}
        <div className="max-h-64 overflow-y-auto whitespace-pre-wrap text-xs leading-relaxed">
          {seg.text}
        </div>
      </TraceCollapsibleContent>
    </TraceCollapsible>
  )
}

/**
 * A tool call, as a Trace row with a CodeBlock payload (the Tool ai-element).
 *
 * One row per call. The status is readable without expanding: a spinner while
 * the call is in flight, a green dot once it answered, a red line if it failed —
 * a failed call is the single most useful thing to see without clicking.
 */
function ToolRow({ seg }: { seg: Extract<Segment, { kind: "tool" }> }) {
  const pending = seg.ok === undefined

  return (
    /*
      Open by default. The row sits collapsed in the registry's Tool pattern,
      but here the payload IS the point of the feature: the person opted into
      letting the model run code, so the script and its output must be readable
      without a second click. The chevron still folds it away once read.
    */
    <TraceCollapsible defaultOpen>
      <TraceCollapsibleTrigger>
        <TraceLine status={pending ? "running" : seg.ok === false ? "error" : "pending"}>
          <TraceIcon>
            {pending ? (
              <Spinner className="size-3" />
            ) : (
              <span
                className={`size-1.5 rounded-full ${seg.ok ? "bg-emerald-500" : "bg-destructive"}`}
              />
            )}
          </TraceIcon>
          <TraceTitle>{seg.name}</TraceTitle>
        </TraceLine>
      </TraceCollapsibleTrigger>
      <TraceCollapsibleContent>
        <div className="space-y-2">
          {seg.args && seg.args !== "{}" && (
            <CodeBlock size="sm">
              <CodeBlockContent wrap className="font-sans text-xs leading-relaxed">
                {prettyJson(seg.args)}
              </CodeBlockContent>
            </CodeBlock>
          )}
          {seg.content !== undefined ? (
            /*
              Raw text: tool output is JSON, file contents or command output, and
              reflowing it would destroy its structure.
            */
            <pre className="max-h-64 overflow-auto whitespace-pre-wrap text-xs leading-relaxed font-sans text-muted-foreground">
              {seg.content.slice(0, 4000)}
              {seg.content.length > 4000 ? "\n… truncated for display" : ""}
            </pre>
          ) : (
            <div className="text-xs text-muted-foreground">Running…</div>
          )}
        </div>
      </TraceCollapsibleContent>
    </TraceCollapsible>
  )
}

/** Pretty-print tool arguments, falling back to the raw string if unparseable. */
function prettyJson(raw: string): string {
  try {
    return JSON.stringify(JSON.parse(raw), null, 2)
  } catch {
    // Arguments stream in fragments, so a partially-received string is normal.
    return raw
  }
}

/**
 * One piece of the model's visible output.
 *
 * The answer is PLAIN TEXT in the message column, not a bubble: the ai-elements
 * Message pattern gives the bubble to the user's message only, and a reply in
 * a bubble reads as a quotation rather than the conversation itself.
 *
 * Always the whole answer - no preview clamp and no "Show more". A transcript
 * that folds old replies hides the thing people scroll back for, and the cost
 * of rendering it in full is paid by memoization instead: `React.memo` here
 * plus `React.memo` on `AssistantTurn` means a streaming commit re-renders only
 * the turn that is actually changing, not every settled answer above it.
 */
const TextBubble = memo(function TextBubble({
  text,
  citations,
}: {
  text: string
  citations?: CitationIndex
}) {
  return (
    <div className="min-w-0 max-w-full text-sm leading-relaxed">
      <Markdown content={text} citations={citations} />
    </div>
  )
})

/**
 * The actions under an assistant turn: copy, like, dislike, regenerate, share.
 *
 * Copy and Share are honest about what they can do: Share uses the Web Share
 * API where it exists (a phone) and falls back to the clipboard, because this
 * dashboard has no public conversation URL to hand out - inventing one would
 * promise a link that 404s.
 *
 * Like and Dislike are session-local: there is no feedback table on the
 * gateway, and a switch that silently writes nowhere would be worse than one
 * that visibly remembers your click for this visit.
 */
function MessageActions({
  text,
  disabled,
  onRegenerate,
}: {
  text: string
  disabled?: boolean
  onRegenerate?: () => void
}) {
  const [copied, setCopied] = useState(false)
  const [shared, setShared] = useState(false)
  const [reaction, setReaction] = useState<"up" | "down" | null>(null)

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(text)
      setCopied(true)
      setTimeout(() => setCopied(false), 1500)
    } catch {
      /* Clipboard refused; leave the button unflipped. */
    }
  }

  const share = async () => {
    const nav = navigator as Navigator & { share?: (data: ShareData) => Promise<void> }
    if (nav.share) {
      try {
        await nav.share({ title: "Waypoint reply", text })
        return
      } catch {
        // The user dismissed the sheet; nothing to report.
        return
      }
    }
    try {
      await navigator.clipboard.writeText(text)
      setShared(true)
      setTimeout(() => setShared(false), 1500)
    } catch {
      /* Clipboard refused; leave the button unflipped. */
    }
  }

  return (
    <div className="flex items-center gap-0.5">
      <Button variant="ghost" size="icon-sm" aria-label="Copy" title={copied ? "Copied" : "Copy message"} onClick={copy}>
        {copied ? <Check className="size-3.5" /> : <Copy className="size-3.5" />}
      </Button>
      <Button
        variant={reaction === "up" ? "secondary" : "ghost"}
        size="icon-sm"
        aria-label="Like"
        aria-pressed={reaction === "up"}
        title="Good answer"
        onClick={() => setReaction((r) => (r === "up" ? null : "up"))}
      >
        <ThumbsUp className="size-3.5" />
      </Button>
      <Button
        variant={reaction === "down" ? "secondary" : "ghost"}
        size="icon-sm"
        aria-label="Dislike"
        aria-pressed={reaction === "down"}
        title="Bad answer"
        onClick={() => setReaction((r) => (r === "down" ? null : "down"))}
      >
        <ThumbsDown className="size-3.5" />
      </Button>
      <Button
        variant="ghost"
        size="icon-sm"
        aria-label="Regenerate"
        title="Regenerate this answer"
        disabled={disabled}
        onClick={onRegenerate}
      >
        <RotateCcw className="size-3.5" />
      </Button>
      <Button variant="ghost" size="icon-sm" aria-label="Share" title={shared ? "Copied" : "Share"} onClick={share}>
        {shared ? <Check className="size-3.5" /> : <Share2 className="size-3.5" />}
      </Button>
    </div>
  )
}

/**
 * The numbered sources of the turn, as a Trace of links (the Sources
 * ai-element).
 *
 * `web_search` answers with a numbered list, and the reply cites `[1]`, `[2]`;
 * the in-text chips stay where they are, and this list gives the whole set one
 * scannable place under the answer. Each row is an anchor wrapping a TraceLine,
 * which Trace styles for exactly that shape.
 */
function SourcesRow({ citations }: { citations: CitationIndex }) {
  const entries = [...citations.entries()]
    .sort((a, b) => a[0] - b[0])
    .flatMap(([index, sources]) => {
      const src = primaryCitation(sources)
      return src ? [{ index, src }] : []
    })

  if (entries.length === 0) return null

  return (
    <div className="mt-1 flex flex-col gap-1">
      <div className="text-[11px] font-medium uppercase tracking-wide text-muted-foreground/70">
        Sources
      </div>
      <Trace>
        {entries.map(({ index, src }) => (
          <a key={index} href={src.url} target="_blank" rel="noreferrer" className="w-fit max-w-full">
            <TraceLine>
              <TraceIcon>
                <Globe className="size-3.5" />
              </TraceIcon>
              <TraceTitle>
                [{index}] {src.title}
              </TraceTitle>
            </TraceLine>
          </a>
        ))}
      </Trace>
    </div>
  )
}

/**
 * An assistant turn: its segments in order, each on its own row.
 *
 * The process rows (thoughts, tool calls) render inside one `Trace` — the
 * Chain-of-Thought / Whole-Turn shape, ordered steps with per-row state — and
 * stay OUTSIDE the answer bubble, because they are process rather than reply
 * and inside a bubble they read as part of the answer.
 *
 * Memoized: `msg` keeps its object identity once a turn settles (the streaming
 * commit replaces only the turn being written), so a long transcript does not
 * re-parse every settled answer on each delta.
 */
const AssistantTurn = memo(function AssistantTurn({
  msg,
  waiting,
}: {
  msg: Message
  waiting: boolean
}) {
  const segments = msg.segments ?? []
  const process = segments.filter((seg) => seg.kind !== "text")

  /*
   * The turn's citation lookup, built from its own tool results.
   *
   * Keyed on `segments` so it is built once per turn rather than once per
   * streamed delta.
   */
  const citations = useMemo(
    () =>
      buildCitationIndex(
        segments.flatMap((seg) => (seg.kind === "tool" && seg.content ? [seg.content] : [])),
      ),
    [segments],
  )

  return (
    <div className="flex min-w-0 flex-col items-start gap-1.5">
      {process.length > 0 && (
        <Trace className="w-full">
          {process.map((seg) => {
            if (seg.kind === "thought") return <ThoughtRow key={seg.key} seg={seg} />
            return <ToolRow key={seg.key} seg={seg} />
          })}
        </Trace>
      )}
      {segments
        .filter((seg): seg is Extract<Segment, { kind: "text" }> => seg.kind === "text")
        .map((seg) => (
          <TextBubble key={seg.key} text={seg.text} citations={citations} />
        ))}
      <SourcesRow citations={citations} />
      {/*
        Before the first segment exists there is nothing to show, so an explicit
        wait row stands in. Without it a slow first token looks like the
        request did nothing at all.
      */}
      {waiting && segments.length === 0 && (
        <TraceLine status="running" className="w-fit">
          <TraceIcon>
            <Spinner className="size-3.5" />
          </TraceIcon>
          <TraceTitle>Thinking…</TraceTitle>
        </TraceLine>
      )}
    </div>
  )
})


/**
 * The jump rail: one tick per user message, on the right edge of the transcript.
 *
 * A long conversation is hard to navigate by scrolling, and the user's own
 * messages are the natural landmarks. Each tick jumps through the scroller's
 * own `scrollToMessage`, so the scroller keeps its bookkeeping (auto-scroll,
 * previous-item peek) instead of a raw `scrollIntoView` fighting it.
 *
 * The tick for the message you are CURRENTLY at is painted `bg-foreground`
 * (near-white in the dark theme) and taller, read from the scroller's own
 * `currentAnchorId` - the items carry `scrollAnchor` for user messages, so the
 * scroller already tracks which one the viewport sits under. Highlighting is
 * therefore scroll-spy, not a guess.
 *
 * Ticks are 36px tall on a phone and 24px on a pointer device: a 4px dot is
 * unhittable with a thumb, and the visual bar stays thin while the hit area
 * grows around it. Hovering a tick grows the bar (animated) and opens a
 * HoverCard with the message text, so a tick can be identified before jumping.
 */
function MessageJumpRail({ messages }: { messages: Message[] }) {
  const { scrollToMessage } = useMessageScroller()
  const { currentAnchorId } = useMessageScrollerVisibility()
  const users = messages.filter((m) => m.role === "user")
  if (users.length < 2) return null

  return (
    <div className="pointer-events-none absolute end-1 top-1/2 z-10 flex max-h-[70%] -translate-y-1/2 flex-col items-center justify-center gap-0.5">
      {users.map((m) => {
        const active = m.id === currentAnchorId
        return (
          <HoverCard key={m.id}>
            <HoverCardTrigger
              render={
                <button
                  type="button"
                  onClick={() => scrollToMessage(m.id, { behavior: "smooth" })}
                  aria-label={`Jump to: ${m.content.slice(0, 40) || "message"}`}
                  aria-current={active ? "true" : undefined}
                  className="group/jump pointer-events-auto flex h-9 w-5 items-center justify-center rounded-full outline-none focus-visible:ring-2 focus-visible:ring-ring md:h-6 md:w-4"
                >
                  <span
                    className={cn(
                      "block w-1 rounded-full transition-all duration-200 ease-out",
                      active
                        ? "h-4 bg-foreground"
                        : "h-1.5 bg-muted-foreground/30 group-hover/jump:h-4 group-hover/jump:bg-foreground/70",
                    )}
                  />
                </button>
              }
            />
            <HoverCardContent side="left" align="center" className="w-72">
              <div className="line-clamp-6 whitespace-pre-wrap text-xs leading-relaxed">
                {m.content || "(attachment only)"}
              </div>
            </HoverCardContent>
          </HoverCard>
        )
      })}
    </div>
  )
}

export default function QuickChat() {
  const { data: accounts, isLoading } = useAccounts()
  const [messages, setMessages] = useState<Message[]>([])
  const [input, setInput] = useState("")
  /*
   * Which conversation this page is showing.
   *
   * Persisted so a refresh reopens the thread you were in rather than dropping
   * you into an empty one — that is the whole point of server-side history, and
   * a conversation you have to find again every reload is barely better than
   * none. `null` means "not started yet": the conversation row is created on the
   * first send, so browsing the page never litters the database with empty chats.
   */
  const [conversationId, setConversationId] = useLocalStorage<string | null>(
    "waypoint.quickchat.conversation",
    null,
  )
  /*
   * The sidebar owns the CLICK, the page owns the conversation.
   *
   * `ChatHistory` moved out of this page and into the chat sidebar, so selecting
   * a thread now happens outside the component that loads it. The id therefore
   * lives in a small shared store (`lib/conversation-selection.ts`) that both
   * subscribe to; `setConversationId` still mirrors it into localStorage so a
   * reload reopens the same thread.
   *
   * `revision` is what makes "New conversation" work from an already-empty page:
   * the id is null either way, so only the counter can tell the page that a
   * deliberate reset happened. Without it, clicking New after New would leave the
   * composer holding the previous draft.
   */
  const { activeId: selectedId, revision: selectionRevision } = useConversationSelection()
  const { toggleSidebar } = useSidebar()
  const { data: conversation } = useConversation(conversationId)
  const createConversation = useCreateConversation()
  const appendMessages = useAppendMessages()
  const { data: prompts } = useSavedPrompts()
  const createPrompt = useCreatePrompt()
  const [settingsOpen, setSettingsOpen] = useState(false)
  /** The `/help` overlay. */
  const [showHelp, setShowHelp] = useState(false)
  /*
   * Provider, model and the toggles are persisted; the MESSAGES are not.
   *
   * A refresh should not make you re-pick a model or re-enable Tools — but a
   * transcript belongs on the server (so it survives a different browser) rather
   * than in localStorage, where it would be per-browser, lost on a cache clear,
   * and out of step with the sidebar.
   */
  const [provider, setProvider] = useLocalStorage<string>("waypoint.quickchat.provider", "")
  const [model, setModel] = useLocalStorage<string>("waypoint.quickchat.model", "")
  const [models, setModels] = useState<string[]>([])
  // Display names from the catalog, keyed by model id. The id sent to the API is
  // not what a person recognises ("deepseek-v4-flash" vs "DeepSeek V4 Flash"),
  // so the picker shows the name and keeps the id only as the value.
  const [modelNames, setModelNames] = useState<Record<string, string>>({})
  const [isStreaming, setIsStreaming] = useState(false)
  /**
   * Whether the composer textarea holds focus.
   *
   * On a phone the on-screen keyboard claims half the viewport, and the control
   * row under the textarea (Tools, Search, the model picker) wraps across two
   * or three lines of exactly the space the keyboard just took. While the user
   * is in the box those three collapse (`max-md:hidden`, applied below); what
   * is left, the provider picker and Send, always fits one row. Tracked in JS
   * because focus is not observable from CSS.
   */
  const [composerFocused, setComposerFocused] = useState(false)
  /**
   * Whether to let the gateway offer MCP tools to the model.
   *
   * Persisted, so a reload does not silently drop tools mid-session — the user's
   * explicit choice. Two things keep that safe:
   *
   *  - The default for a fresh browser is still **false**, so nothing opts in on
   *    someone's behalf.
   *  - The permission check and the per-server `invocable` switch are both
   *    server-side, so a stale `true` here cannot execute anything the operator
   *    has not already allowed. This flag only decides whether the REQUEST asks.
   */
  const [useMcp, setUseMcp] = usePersistedFlag("waypoint.quickchat.tools", false)
  /**
   * Let the model search the web for this conversation.
   *
   * Persisted like the Tools toggle, and safe for the same reason: it only
   * decides whether the REQUEST advertises the `web_search` tool. The gateway
   * runs the search, so a stale `true` cannot reach anything the operator has
   * not already configured.
   */
  const [useSearch, setUseSearch] = usePersistedFlag("waypoint.quickchat.search", false)
  /**
   * Let the model run short Python scripts in the gateway's sandbox container.
   *
   * Persisted like the other tool toggles, and safe for the same reason: it
   * only decides whether the REQUEST advertises the `python` tool. The script
   * runs in a dedicated container (stdlib only, no network, rlimits), so a
   * stale `true` cannot reach anything the operator has not deployed - an
   * instance without the sandbox reports that through the tool result itself.
   */
  const [usePython, setUsePython] = usePersistedFlag("waypoint.quickchat.python", false)
  /**
   * Files staged for the next message.
   *
   * Held in memory only — never persisted, and deliberately. An attachment is
   * part of the message you are about to send, not a setting, and writing
   * document bytes into localStorage would leave a copy of the user's file on
   * disk after they thought it was gone. A refresh clears them, which is the
   * honest behaviour.
   */
  const [pendingFiles, setPendingFiles] = useState<PendingFile[]>([])
  const fileInputRef = useRef<HTMLInputElement | null>(null)
  const providerAnchor = useComboboxAnchor()

  const activeAccounts = (accounts ?? []).filter((a: any) => a.active)

  /**
   * True only while the textarea holds focus, i.e. while the on-screen
   * keyboard is up. The moment the user taps away the three wide controls come
   * back, even mid-message: staged text no longer keeps them hidden, because a
   * collapse that survives the blur read as "the buttons vanished because I
   * typed something". Drives `max-md:hidden` on those controls; desktop never
   * hits it.
   */
  const composerCompact = composerFocused

  /**
   * Logo for the live-event row, taken from the provider being streamed to.
   *
   * The live row mirrors an assistant row — avatar included — so it reads as
   * "the reply that is arriving" rather than a detached status line.
   */

  useEffect(() => {
    if (!provider) {
      setModels([])
      setModelNames({})
      return
    }    const loadModels = async () => {
      try {
        const res = await api.get(`/providers/${provider}/models`)
        if (res.data.success) {
          // The API already drops ids the catalog cannot name, so every entry
          // here has a display name; the fallback only guards a stale payload.
          const names: Record<string, string> = {}
          for (const detail of res.data.details ?? []) {
            if (detail?.id && detail.name) names[detail.id] = detail.name
          }
          setModelNames(names)
          const routable = (res.data.data ?? []).filter((id: string) => names[id])
          setModels(routable)

          /*
           * A PERSISTED model can outlive its own routability — a provider
           * renames ids, or an account stops syncing. The restored selection
           * would then be sent to the API and fail with "unknown model", looking
           * like a gateway fault rather than a stale picker.
           *
           * The functional form reads the CURRENT value without adding `model`
           * to this effect's dependencies, which would otherwise re-fetch the
           * model list on every selection change.
           */
          setModel((prev) => (prev && !routable.includes(prev) ? "" : prev))
        } else {
          setModels([])
          setModelNames({})
        }
      } catch {
        setModels([])
        setModelNames({})
      }
    }
    loadModels()
  }, [provider])

  const modelLabel = (id: string) => modelNames[id] ?? id

  /*
   * Follow the sidebar's selection.
   *
   * Skipped on the very first run: `selectionRevision` starts at 0 with a null
   * id, and applying that would wipe the conversation restored from localStorage
   * before the user has touched anything. From the first click onward, the store
   * is the intent and the persisted id follows it — including `null`, which is
   * "start a new conversation" and therefore also clears the composer draft and
   * any staged files, since they belonged to the thread being left.
   */
  const lastSelectionRef = useRef(0)
  useEffect(() => {
    if (selectionRevision === lastSelectionRef.current) return
    lastSelectionRef.current = selectionRevision

    setConversationId(selectedId)
    if (selectedId === null) {
      setInput("")
      setPendingFiles([])
      setMessages([])
    }
  }, [selectionRevision, selectedId, setConversationId])

  /*
   * Hydrate the transcript from the stored conversation.
   *
   * Runs whenever the loaded conversation changes — switching threads, or a
   * refresh restoring the saved id. `segments` comes back as `unknown` from the
   * API (it is the client's own render shape, round-tripped verbatim), so it is
   * cast here at the one place that owns the type rather than widening it in the
   * hook.
   */
  useEffect(() => {
    if (!conversation) return
    setMessages(
      conversation.messages.map((m) => ({
        id: m.id,
        role: m.role,
        content: m.content,
        createdAt: new Date(m.createdAt).getTime(),
        segments: (m.segments as Segment[] | null) ?? undefined,
        provider: m.provider ?? undefined,
        model: m.model ?? undefined,
        tokens: m.tokens ?? undefined,
        latency: m.latency ?? undefined,
        outputTokens: m.outputTokens ?? undefined,
        ttftMs: m.ttftMs ?? undefined,
        // Recomputed rather than stored: TPS is a pure function of two values the
        // row already carries, so persisting it would be a third thing to keep
        // in step for no gain.
        tps: tokensPerSecond(m.outputTokens ?? undefined, m.latency ?? 0),
      })),
    )
  }, [conversation])

  /*
   * Start a fresh conversation. Nothing is created until the first message.
   *
   * Routed through the shared store rather than set locally: the sidebar is the
   * other reader of "which conversation is open", and a page-only reset would
   * leave its active row highlighted on the thread you just left.
   */
  const startNewConversation = () => {
    setActiveConversation(null)
  }

  /** Switch to a stored conversation. */
  const openConversation = (id: string) => {
    if (id === conversationId) return
    setActiveConversation(id)
    // Cleared immediately so the previous thread's messages cannot flash while
    // the new one loads.
    setMessages([])
  }

  /**
   * Run a slash command.
   *
   * Returns true when the input WAS a command, so the caller knows not to send
   * it as a message. An unknown command also returns true and says so — sending
   * "/hepl" to the model would produce a confusing answer about a typo rather
   * than telling the user the command does not exist.
   */
  const runCommand = (raw: string): boolean => {
    const parsed = parseSlash(raw)
    if (!parsed) return false

    switch (parsed.name) {
      case "help":
        setShowHelp(true)
        return true
      case "new":
        startNewConversation()
        return true
      case "clear":
        setMessages([])
        return true
      case "settings":
        setSettingsOpen(true)
        return true
      case "history":
        /*
         * The history is the app sidebar now, so this toggles THAT rather than a
         * panel inside the page. Same shortcut, same meaning ("show or hide the
         * conversation list"), one implementation of the sidebar.
         */
        toggleSidebar()
        return true
      case "model":
        // Focus rather than pick: the user still chooses, this only saves a click.
        document.querySelector<HTMLInputElement>('input[placeholder="Model"], input[placeholder="No models"]')?.focus()
        return true
      default:
        toast.error(`Unknown command: /${parsed.name}. Try /help.`)
        return true
    }
  }

  /**
   * Save a completed turn to the active conversation.
   *
   * Creates the conversation on the FIRST turn if one does not exist yet, so
   * merely visiting the page never writes an empty chat to the database.
   *
   * A storage failure is reported but swallowed: the user already has their
   * answer on screen, and throwing here would replace a good reply with an error
   * toast. The transcript staying in memory for this session is an acceptable
   * degradation, and saying so is better than pretending it saved.
   */
  const persistTurn = async (args: {
    text: string
    fileSummaries: { name: string; size: number }[]
    segments: Segment[]
    usage: any
    elapsed: number
    firstTokenAt: number | null
    /** Regenerate: the prompt is already saved, so only the answer is appended. */
    assistantOnly?: boolean
  }) => {
    try {
      let id = conversationId
      if (!id) {
        const created = await createConversation.mutateAsync()
        id = created.id
        setConversationId(id)
      }

      const answer: OutgoingMessage = {
        role: "assistant",
        // The segments ARE the reply; `content` is kept as the plain-text
        // fallback so an export or a future non-segment renderer still works.
        content: args.segments
          .filter((s): s is Extract<Segment, { kind: "text" }> => s.kind === "text")
          .map((s) => s.text)
          .join("\n"),
        segments: args.segments,
        ...(provider ? { provider } : {}),
        ...(model ? { model } : {}),
        ...(args.usage?.total_tokens ? { tokens: args.usage.total_tokens } : {}),
        latency: args.elapsed,
        ...(args.usage?.completion_tokens ? { outputTokens: args.usage.completion_tokens } : {}),
        ...(args.firstTokenAt ? { ttftMs: args.firstTokenAt - (Date.now() - args.elapsed) } : {}),
      }

      const outgoing: OutgoingMessage[] = args.assistantOnly
        ? [answer]
        : [
            {
              role: "user",
              content: args.text,
              ...(args.fileSummaries.length ? { attachments: args.fileSummaries } : {}),
            },
            answer,
          ]

      await appendMessages.mutateAsync({ id, messages: outgoing })
    } catch (err: any) {
      toast.error(`Answer not saved to history: ${err?.message ?? "unknown error"}`)
    }
  }

  /**
   * Run one turn: stream the answer for `text` over `history`.
   *
   * Extracted from the submit handler so Regenerate re-runs a turn instead of
   * pretending to type it. The two paths differ only in where `history` and
   * `text` come from; everything below this comment is the one streaming
   * implementation both use.
   */
  const runTurn = async (args: {
    text: string
    files: PendingFile[]
    fileSummaries: { name: string; size: number }[]
    history: Message[]
    /**
     * Regenerate: the prompt is already in the saved conversation, so only the
     * new answer is appended. Re-posting the user message would file the same
     * question twice.
     */
    assistantOnly?: boolean
  }) => {
    const { text, files, fileSummaries, history, assistantOnly } = args
    setIsStreaming(true)

    /*
     * The turn is built as an ordered segment list, appended to as the stream
     * arrives — so the transcript shows thought → tool → answer in the order
     * they actually happened rather than three things crammed into one bubble.
     *
     * Held in a local variable and committed with `setSegments`, so the async
     * loop never reads a stale `messages` closure.
     */
    const assistantId = newId()
    let segments: Segment[] = []
    /** Timestamps of the currently-open thought, for its frozen duration. */
    const thoughtStart = new Map<string, number>()
    /** Model-requested tool calls by index, so name/args can accumulate. */
    const pendingCalls = new Map<number, string>()
    /** Timestamp of the first VISIBLE content token — the wait a user perceives. */
    let firstTokenAt: number | null = null
    const started = Date.now()

    const commit = (patch: Partial<Message> = {}) => {
      setMessages((prev) => {
        const existing = prev.find((m) => m.id === assistantId)
        const next: Message = {
          id: assistantId,
          role: "assistant",
          content: "",
          createdAt: Date.now(),
          /*
           * `provider` and `model` belong on EVERY commit, not just the last one.
           *
           * They are known from the moment the request starts, and the row's
           * avatar, name and model badge all read from them. Setting them only at
           * the end meant the whole streaming phase rendered a generic "AI"
           * avatar and an "AI" label with no model badge, then swapped to the
           * real provider mid-conversation — which reads as the wrong author.
           */
          provider,
          model,
          segments: [...segments],
          ...patch,
        }
        return existing
          ? prev.map((m) => (m.id === assistantId ? { ...m, ...next } : m))
          : [...prev, next]
      })
    }
    const upsertAssistant = commit

    try {
      const token = localStorage.getItem("persist:waypoint-auth")
      const parsed = token ? JSON.parse(token) : null
      const jwt = parsed?.accessToken ? JSON.parse(parsed.accessToken) : null

      // Stream via the API's SSE endpoint rather than buffering the whole answer.
      const base = import.meta.env.VITE_API_URL ?? ""
      const res = await fetch(`${base}/v1/chat/completions`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          ...(jwt ? { Authorization: `Bearer ${jwt}` } : {}),
        },
        body: JSON.stringify({
          model,
          stream: true,
          ...(useMcp ? { mcp: true } : {}),
          // Gateway extension: let the model search. Independent of `mcp`.
          ...(useSearch ? { web_search: true } : {}),
          // Gateway extension: let the model run Python in the sandbox.
          // Independent of both `mcp` and `web_search`.
          ...(usePython ? { python: true } : {}),
          /*
           * Attachments ride on the request rather than a separate upload.
           * Extraction happens in memory and belongs to this one turn, so an
           * upload endpoint would need storage and a cleanup story purely to hold
           * a file across two requests.
           */
          ...(files.length
            ? { attachments: files.map((f) => ({ name: f.name, data: f.data })) }
            : {}),
          messages: history.map((m) => ({ role: m.role, content: m.content })),
        }),
      })

      if (!res.ok || !res.body) {
        throw new Error(`Request failed (${res.status})`)
      }

      const reader = res.body.getReader()
      const decoder = new TextDecoder()
      let buffer = ""
      // Tool-call arguments arrive as fragments keyed by index.
      const toolFragments = new Map<number, { name: string; args: string; id: string }>()
      let usage: any = null

      while (true) {
        const { done, value } = await reader.read()
        if (done) break
        buffer += decoder.decode(value, { stream: true })

        let idx: number
        while ((idx = buffer.indexOf("\n\n")) >= 0) {
          const frame = buffer.slice(0, idx)
          buffer = buffer.slice(idx + 2)
          const line = frame.split("\n").find((l) => l.startsWith("data: "))
          if (!line) continue
          const payload = line.slice(6)
          if (payload === "[DONE]") continue

          let parsedFrame: any
          try {
            parsedFrame = JSON.parse(payload)
          } catch {
            continue
          }

          if (parsedFrame.error) throw new Error(parsedFrame.error.message ?? "Stream error")
          if (parsedFrame.usage) usage = parsedFrame.usage

          /*
           * Gateway-executed MCP tool. Read BEFORE the `delta` check: this frame
           * carries no choices at all, so treating it as a normal chunk would
           * drop it and the transcript would show a question followed by an
           * answer with no sign a local process ran in between.
           */
          const toolResult = parsedFrame.waypoint_tool_result
          if (toolResult) {
            const resultId = String(toolResult.tool_call_id ?? "")
            // Complete the pending segment the tool_call delta opened, so the
            // running spinner becomes a green/red dot on the SAME row rather
            // than a second marker appearing beside it.
            const idx = segments.findIndex(
              (s) => s.kind === "tool" && s.callId && s.callId === resultId,
            )
            if (idx >= 0) {
              segments = segments.map((s, i) =>
                i === idx && s.kind === "tool"
                  ? {
                      ...s,
                      ok: toolResult.ok !== false,
                      content: String(toolResult.content ?? ""),
                      name: String(toolResult.name ?? s.name),
                    }
                  : s,
              )
            } else {
              // No matching request frame (a gateway-executed tool whose call
              // frame we did not see). Still show it, so the transcript is honest.
              segments = [
                ...segments,
                {
                  kind: "tool",
                  key: `x${++nextId}`,
                  name: String(toolResult.name ?? "tool"),
                  args: "",
                  ok: toolResult.ok !== false,
                  content: String(toolResult.content ?? ""),
                },
              ]
            }
            commit()
            continue
          }

          const delta = parsedFrame.choices?.[0]?.delta
          if (!delta) continue

          /*
           * Reasoning arrives under `reasoning_content` (the DeepSeek spelling the
           * gateway emits). Kept off the text channel — it is the model's
           * scratchpad, not its answer.
           *
           * A NEW thought segment opens whenever the previous segment is not a
           * live thought, so reasoning that resumes after an answer or a tool
           * call becomes its own marker instead of growing the first one.
           */
          if (typeof delta.reasoning_content === "string" && delta.reasoning_content) {
            const last = segments[segments.length - 1]
            if (last?.kind === "thought" && last.live) {
              segments = [
                ...segments.slice(0, -1),
                { ...last, text: last.text + delta.reasoning_content },
              ]
            } else {
              const key = `r${++nextId}`
              thoughtStart.set(key, Date.now())
              segments = [...segments, { kind: "thought", key, text: delta.reasoning_content, live: true }]
            }
            commit()
          }

          if (typeof delta.content === "string" && delta.content) {
            // First visible token closes the open thought, freezing its duration.
            const key = segments.find(
              (s) => s.kind === "thought" && s.live,
            )?.key
            if (key) {
              segments = segments.map((s) =>
                s.kind === "thought" && s.key === key
                  ? { ...s, live: false, durationMs: Date.now() - (thoughtStart.get(key) ?? Date.now()) }
                  : s,
              )
            }
            // Stamped on the first VISIBLE token, not on reasoning: the point of
            // TTFT is the wait before the user sees anything.
            if (firstTokenAt === null) firstTokenAt = Date.now()
            // Starts a NEW text segment unless the last one is already text, so
            // an answer after a tool call is separate from an answer before it.
            segments = appendText(segments, delta.content)
            commit()
          }

          for (const call of delta.tool_calls ?? []) {
            const index = call.index ?? 0
            const cur = toolFragments.get(index) ?? { name: "", args: "", id: "" }
            if (call.id) cur.id = call.id
            if (call.function?.name) cur.name = call.function.name
            if (call.function?.arguments) cur.args += call.function.arguments
            toolFragments.set(index, cur)

            /*
             * Show the call as it is REQUESTED, before any result exists, so the
             * reader sees which tool is running rather than an unexplained pause.
             * Keyed by call index so the later result completes this same row.
             */
            const existing = segments.findIndex(
              (s) => s.kind === "tool" && s.callIndex === index,
            )
            const row: Segment = {
              kind: "tool",
              key: `c${index}-${cur.id || index}`,
              name: cur.name || "tool",
              args: cur.args,
              callId: cur.id || undefined,
              callIndex: index,
            }
            segments =
              existing >= 0
                ? segments.map((s, i) =>
                    // Keep the original key so React reuses the row the user may
                    // already have expanded, instead of remounting it closed.
                    i === existing ? { ...row, key: s.key, ok: undefined } : s,
                  )
                : [...segments, row]
            commit()
          }
        }
      }

      // Close any thought still open when the stream ended without visible text
      // (a tool-only turn), so its header stops shimmering.
      segments = segments.map((s) =>
        s.kind === "thought" && s.live
          ? { ...s, live: false, durationMs: Date.now() - (thoughtStart.get(s.key) ?? Date.now()) }
          : s,
      )

      const elapsed = Date.now() - started
      commit({
        model,
        provider,
        tokens: usage?.total_tokens,
        latency: elapsed,
        // Output-only tokens/sec: `total_tokens` includes the prompt, which would
        // flatter the number on a long input. Same definition the dashboard's
        // Request Log uses (outputTokens / latencyMs), so the two agree.
        outputTokens: usage?.completion_tokens,
        tps: tokensPerSecond(usage?.completion_tokens, elapsed),
        ttftMs: firstTokenAt ? firstTokenAt - started : undefined,
      })

      // A turn that produced no text at all but DID run tools is legitimate (the
      // model may have answered entirely through a tool), so only say "empty"
      // when there is genuinely nothing on screen.
      if (segments.length === 0) {
        segments = appendText([], "(empty response)")
        commit()
      }

      /*
       * Persist the turn, once it has settled.
       *
       * NOT inside the streaming loop: an assistant turn's segments only reach
       * their final form when the stream ends, so writing mid-flight would store
       * a partial transcript that a reload renders wrongly.
       *
       * Awaited so the sidebar's title and ordering update with the answer rather
       * than a turn behind it. Failure is surfaced but not fatal — see below.
       */
      await persistTurn({ text, fileSummaries, segments, usage, elapsed, firstTokenAt, assistantOnly })
    } catch (err: any) {
      const errMsg = err?.message ?? "Request failed"
      segments = appendText(segments, `Error: ${errMsg}`)
      commit()
      toast.error(errMsg)
    } finally {
      setIsStreaming(false)
    }
  }

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault()

    /*
     * Commands are handled BEFORE the send guard. Sent with no provider selected,
     * `/help` must still work — refusing it because no model is chosen would make
     * the one command you need when stuck the one you cannot run.
     */
    if (runCommand(input)) {
      setInput("")
      return
    }

    // A message with only files and no text is legitimate ("what is this?"),
    // so the text field is not required when something is attached.
    if ((!input.trim() && pendingFiles.length === 0) || !provider || !model || isStreaming) return

    const text = input.trim()
    const files = pendingFiles
    /*
     * Only the NAME and size are kept for history.
     *
     * The extracted text was already folded into the request that is about to be
     * answered, and storing document contents would mean retaining a copy of the
     * user's file indefinitely for no functional gain — the transcript only needs
     * to record that a file was attached.
     */
    const fileSummaries = files.map((f) => ({ name: f.name, size: f.size }))

    const userMessage: Message = { id: newId(), role: "user", content: text, createdAt: Date.now() }
    const history = [...messages, userMessage]
    setMessages(history)
    setInput("")
    // Cleared immediately: the files are captured in `files` above, and leaving
    // them staged would attach them again to the next message too.
    setPendingFiles([])

    await runTurn({ text, files, fileSummaries, history })
  }

  /**
   * Re-run an assistant turn from its own prompt.
   *
   * The turn is replaced in the transcript: everything from the prompt onward is
   * dropped before the new answer streams in, so the old answer does not sit
   * above the new one. Attachments are not re-sent — the extracted text is not
   * retained (see `persistTurn`), and re-uploading bytes the user already sent
   * would be a surprise.
   */
  const handleRegenerate = async (assistantMsg: Message) => {
    if (isStreaming) return
    const idx = messages.findIndex((m) => m.id === assistantMsg.id)
    if (idx < 0) return

    // The prompt that produced this turn: nearest user message BEFORE it.
    let userIdx = -1
    for (let i = idx - 1; i >= 0; i--) {
      if (messages[i].role === "user") {
        userIdx = i
        break
      }
    }
    if (userIdx < 0) return

    const prompt = messages[userIdx]
    const history = messages.slice(0, userIdx + 1)
    setMessages(history)
    await runTurn({
      text: prompt.content,
      files: [],
      fileSummaries: [],
      history,
      assistantOnly: true,
    })
  }

  if (isLoading) {
    return (
      // Same bounded column as the loaded state, so the skeleton occupies the
      // region the real content will and nothing jumps when accounts arrive.
      <div className="flex h-full min-h-0 flex-col">
        <Skeleton className="h-10 w-full mb-4" />
        <Skeleton className="flex-1 w-full" />
      </div>
    )
  }

  return (
    /*
     * The composer is ALWAYS bottom-aligned, in both states.
     *
     * Structure, not arithmetic: every branch above the composer carries `flex-1`
     * so it absorbs the free space and the composer is pushed to the bottom edge.
     * The container itself is a bounded flex column.
     *
     * The height comes from `h-full`, which resolves because Layout's wrapper is
     * itself `h-full` (a definite height) rather than `min-h-full`. It used to be
     * `min-h-full` — a floor, not a cap — so the wrapper grew with content, a
     * percentage-height child inherited that growth, and a long conversation
     * pushed the composer 8.2M px down the page.
     *
     * Do NOT reintroduce viewport arithmetic here (`calc(100dvh - Npx)`). It was
     * tried: every version was off by the shell's exact chrome (48px header + 32px
     * wrapper padding), and being 8-16px wrong put a scrollbar back on the page.
     * The layout knows its own height — inherit it instead of recomputing it.
     */
    /*
     * The conversation column only. The history was a `ResizablePanel` here, and
     * it is now the app sidebar (`components/chat-sidebar.tsx`), so chat owns one
     * column instead of a split. That removes the drag arithmetic along with the
     * panel: the sidebar already has its own width and its own collapse control,
     * and keeping a second, page-local notion of "how wide is the history" would
     * be two answers to one question.
     */
    <div className="flex h-full min-h-0 flex-col">
      {messages.length === 0 ? (
        // flex-1 is load-bearing: without it this cannot absorb the free space
        // and the composer below ends up mid-page instead of at the bottom.
        <div className="flex flex-1 flex-col items-center justify-center text-muted-foreground">
          <Zap className="h-16 w-16 mb-4 opacity-20" />
          <p className="text-lg font-medium">Quick Chat</p>
          <p className="text-sm">Select a provider and model, then start chatting.</p>
        </div>
      ) : (
        <MessageScrollerProvider autoScroll scrollPreviousItemPeek={48}>
          {/* flex-1 + min-h-0: takes the leftover height and may shrink. */}
          <MessageScroller className="min-h-0 flex-1">
            <MessageScrollerViewport>
              <MessageScrollerContent className="gap-0">
                {messages.map((msg) => {
                  const urlName = msg.provider ? toUrlName(msg.provider) : ""
                  const logo = urlName ? providerLogos[urlName] : null
                  const label = msg.provider ? providerLabels[urlName] ?? msg.provider : ""
                  const isUser = msg.role === "user"
                  return (
                    <MessageScrollerItem
                      key={msg.id}
                      messageId={msg.id}
                      scrollAnchor={isUser}
                      className="py-2"
                    >
                      {/*
                        One Message per transcript row: avatar and content
                        column, reversed for the user so the avatar sits on the
                        right.
                      */}
                      <Message align={isUser ? "end" : "start"}>
                        {/*
                          Avatar at the START of the row, beside the header.

                          The USER gets an Avatar (a container, because the
                          fallback is a glyph). The MODEL gets the logo itself:
                          wrapping it in an Avatar put a ring and a muted disc
                          around a mark that already is the identity, so the
                          logo renders bare at the same 32px slot.

                          `MessageAvatar` defaults to `self-end` (and lifts
                          itself by 2rem when a footer exists), which put the
                          avatar next to the stats line and left the provider
                          name floating on its own. `self-start` wins over the
                          component's `self-end` through `cn`, and the footer
                          lift is cancelled for the same reason.
                        */}
                        {isUser ? (
                          <MessageAvatar className="self-start group-has-data-[slot=message-footer]/message:translate-y-0">
                            <Avatar className="size-8">
                              <AvatarFallback>
                                <User className="size-4" />
                              </AvatarFallback>
                            </Avatar>
                          </MessageAvatar>
                        ) : logo ? (
                          <img
                            src={logo}
                            alt={label}
                            className="mt-0.5 size-8 shrink-0 self-start object-contain dark:grayscale dark:brightness-0 dark:invert"
                          />
                        ) : (
                          <span className="mt-0.5 flex size-8 shrink-0 items-center justify-center self-start text-xs font-bold text-muted-foreground">
                            AI
                          </span>
                        )}
                        <MessageContent className="gap-1.5">
                          {/*
                            `px-0`: the header labels the content, so it starts
                            where the content starts. The component's default
                            `px-3` indented the provider name 12px right of the
                            answer text, and pulled "You" 12px left of the
                            bubble's right edge - the two "shifted" edges.
                          */}
                          <MessageHeader className="px-0">
                            <span>{isUser ? "You" : label || "AI"}</span>
                            {msg.provider && (
                              <Badge variant="secondary">
                                {modelNames[msg.model ?? ""] ?? msg.model}
                              </Badge>
                            )}
                          </MessageHeader>
                          {isUser ? (
                            <UserBubble msg={msg} />
                          ) : (
                            <AssistantTurn
                              msg={msg}
                              /*
                               * `waiting` only for the turn still streaming: a
                               * settled turn with no segments must stay empty
                               * rather than shimmer forever.
                               */
                              waiting={isStreaming && msg.id === messages[messages.length - 1]?.id}
                            />
                          )}
                          {/*
                            Footer: the stats line ABOVE the action buttons, for
                            the assistant turn only. The user's message has no
                            measurements and nothing to copy that is not already
                            in the box they typed it into.

                            Stacked, not inline: the stats are a caption for the
                            turn while the buttons are controls, and a single
                            row of five buttons plus a timestamp put the two on
                            the same footing.

                            Stats are gated on having MEASUREMENTS, not on
                            `provider`: now that provider is set from the first
                            commit, keying it on provider showed a lone
                            timestamp for the whole streaming phase, before any
                            number existed.

                            Kept short — it sits under every reply, so a long
                            sentence repeated down the page is noise. The full
                            detail (exact date, total latency, time to first
                            token) is in the `title`, and permanently in the
                            Request Log's drawer.
                          */}
                          {!isUser && (
                            <MessageFooter
                              className="flex-col items-start gap-1 px-0"
                              title={[
                                new Date(msg.createdAt).toLocaleString(),
                                msg.tokens ? `${msg.tokens} total tokens` : null,
                                msg.latency ? `${msg.latency}ms total` : null,
                                msg.ttftMs ? `${msg.ttftMs}ms to first token` : null,
                              ]
                                .filter(Boolean)
                                .join(" · ")}
                            >
                              {(msg.tokens || msg.latency) && (
                                <span>
                                  {new Date(msg.createdAt).toLocaleTimeString("en-US", {
                                    hour: "numeric",
                                    minute: "2-digit",
                                  })}
                                  {msg.tokens ? ` · ${msg.tokens} tok` : ""}
                                  {msg.latency ? ` · ${(msg.latency / 1000).toFixed(1)}s` : ""}
                                  {/*
                                    Only rendered when it is a real measurement.
                                    A provider that reports no usage would otherwise
                                    show "0 tok/s", which reads as a fact rather than
                                    a gap.
                                  */}
                                  {msg.tps ? ` · ${msg.tps.toFixed(1)} tok/s` : ""}
                                </span>
                              )}
                              <MessageActions
                                text={(msg.segments ?? [])
                                  .filter((seg): seg is Extract<Segment, { kind: "text" }> => seg.kind === "text")
                                  .map((seg) => seg.text)
                                  .join("\n\n")}
                                disabled={isStreaming}
                                onRegenerate={() => void handleRegenerate(msg)}
                              />
                            </MessageFooter>
                          )}
                        </MessageContent>
                      </Message>
                    </MessageScrollerItem>
                  )
                })}
                  </MessageScrollerContent>
                </MessageScrollerViewport>
                {/*
                  Inside the provider: the rail reads the scroller's context.
                  After the viewport so it paints above the transcript, before
                  the scroll-to-bottom button so the two never overlap.
                */}
                <MessageJumpRail messages={messages} />
                <MessageScrollerButton className="rounded-full" />
              </MessageScroller>
            </MessageScrollerProvider>
          )}

          {/* Composer.
              A normal flex child, NOT `absolute bottom-0`. Absolute pinning only
              looked correct while the content was short: as the message list grew
              the page scrolled and carried the composer with it. As a sibling it
              stays put because the scroller above absorbs the overflow. */}
          {/*
            `@container/composer` makes the form its own query host.

            The composer's breakpoints must follow the width of the CHAT COLUMN,
            not the viewport: the same 900px window leaves the column ~440px with
            the history panel open and ~680px with it closed, so a viewport
            breakpoint would size the controls for a width they do not have. The
            container sits on the form (not the column) so the message list keeps
            its own layout untouched.
          */}
          <form onSubmit={handleSubmit} className="@container/composer shrink-0 pt-3">
            {/*
              Staged-file chips, above the input.

              Shown as a row rather than inside the text field so the filename and
              size are readable and each file can be removed individually without
              touching the text you have typed.
            */}
            {pendingFiles.length > 0 && (
              <div className="mb-2 flex flex-wrap gap-1.5">
                {pendingFiles.map((f) => (
                  <span
                    key={f.id}
                    className="flex items-center gap-1.5 rounded-md border bg-muted/40 px-2 py-1 text-xs"
                    title={`${f.name} · ${formatBytes(f.size)}`}
                  >
                    <Paperclip className="size-3 shrink-0 text-muted-foreground" />
                    <span className="max-w-[16rem] truncate">{f.name}</span>
                    <span className="text-muted-foreground">{formatBytes(f.size)}</span>
                    <button
                      type="button"
                      onClick={() => setPendingFiles((prev) => prev.filter((p) => p.id !== f.id))}
                      className="text-muted-foreground hover:text-foreground"
                      aria-label={`Remove ${f.name}`}
                    >
                      <X className="size-3" />
                    </button>
                  </span>
                ))}
              </div>
            )}
            <InputGroup className="has-disabled:opacity-100 has-disabled:bg-transparent dark:has-disabled:bg-input/30">
              <InputGroupTextarea
                id="chat-input"
                value={input}
                onChange={(e) => setInput(e.target.value)}
                onFocus={() => setComposerFocused(true)}
                onBlur={() => setComposerFocused(false)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && !e.shiftKey) {
                    e.preventDefault()
                    e.currentTarget.form?.requestSubmit()
                  }
                }}
                placeholder={
                  !provider || !model
                    ? "Select provider and model, or type /help"
                    : "Type a message, or / for commands"
                }
                /*
                 * Only disabled while STREAMING — not for a missing provider.
                 *
                 * Commands like `/help` and `/history` need no model, and they are
                 * exactly the commands you want when the composer is otherwise
                 * unusable. Blocking them on "no provider selected" made the help
                 * command unreachable at the one moment it is most needed. Sending
                 * an actual message without a provider is still refused, in
                 * `handleSubmit`.
                 */
                disabled={isStreaming}
              />
              {/*
                The control row wraps instead of overflowing.

                Every child here used to be a fixed-width or `shrink-0` item, so
                at a narrow column the run grew wider than the group; because the
                row is right-aligned the excess came out on the LEFT, which is why
                Tools was the control that got clipped. Now the row wraps, the two
                pickers carry `flex-1` with a `min-w-28` floor so they truncate
                rather than push, and the secondary labels (counter, "Tools",
                "Search", "Send") drop out below `@lg/@2xl` of composer width.

                On a phone there is one further step: while the user is composing
                (in the box, or text already staged) Tools, Search and the model
                picker hide outright (`composerCompact` + `max-md:hidden`), so the
                row keeps a single line under the on-screen keyboard instead of
                wrapping into the space it just claimed.
              */}
              <InputGroupAddon align="block-end" className="flex-wrap justify-end gap-1.5">
                {/* The count is the least useful thing in the row, so it is the
                    first to go when the composer is narrow. */}
                <InputGroupText className="hidden @lg/composer:flex">{input.length}/4000</InputGroupText>
                {/*
                  MCP opt-in for this conversation.

                  Labelled "Tools" rather than "MCP" because the consequence is
                  what matters to the person clicking it — and the tooltip says
                  plainly that it runs registered servers, since that is a real
                  privilege rather than a display preference.
                */}
                <Button
                  type="button"
                  variant={useMcp ? "secondary" : "ghost"}
                  size="sm"
                  className={cn("h-7 gap-1.5 px-2 text-xs", composerCompact && "max-md:hidden")}
                  onClick={() => setUseMcp((v) => !v)}
                  aria-pressed={useMcp}
                  aria-label="Tools"
                  title={
                    useMcp
                      ? "MCP tools enabled. The model may run registered servers"
                      : "Let the model call registered MCP tools"
                  }
                >
                  <Wrench className="size-3.5" />
                  {/* Below 42rem of composer width the label is dropped; the glyph,
                      the tooltip and the aria-label still say which switch this
                      is, and the icon never stretches or clips the row. */}
                  <span className="hidden @2xl/composer:inline">Tools</span>
                </Button>
                {/*
                  Web search, beside Tools.

                  Separate from Tools because it is a different capability with a
                  different mechanism: search is the gateway's own tool and needs
                  no registered MCP server, so bundling them would make one switch
                  silently control two unrelated things.
                */}
                <Button
                  type="button"
                  variant={useSearch ? "secondary" : "ghost"}
                  size="sm"
                  className={cn("h-7 gap-1.5 px-2 text-xs", composerCompact && "max-md:hidden")}
                  onClick={() => setUseSearch((v) => !v)}
                  aria-pressed={useSearch}
                  aria-label="Search"
                  title={
                    useSearch
                      ? "Web search enabled. The model may search the web"
                      : "Let the model search the web"
                  }
                >
                  <Globe className="size-3.5" />
                  <span className="hidden @2xl/composer:inline">Search</span>
                </Button>
                {/*
                  Python, beside Search.

                  A third gateway capability with its own mechanism: the sandbox
                  container. Like Search it is request-level opt-in, and like
                  Search a stale `true` cannot execute anything the instance has
                  not deployed - if the sandbox container is missing the tool
                  reports that back to the model instead of failing the turn.
                */}
                <Button
                  type="button"
                  variant={usePython ? "secondary" : "ghost"}
                  size="sm"
                  className={cn("h-7 gap-1.5 px-2 text-xs", composerCompact && "max-md:hidden")}
                  onClick={() => setUsePython((v) => !v)}
                  aria-pressed={usePython}
                  aria-label="Python"
                  title={
                    usePython
                      ? "Python sandbox enabled. The model may run short stdlib-only scripts"
                      : "Let the model run Python in the sandbox"
                  }
                >
                  <SquareTerminal className="size-3.5" />
                  <span className="hidden @2xl/composer:inline">Python</span>
                </Button>
                {/*
                  The provider wrapper is the flex item, not the combobox.

                  `min-w-28` is a floor rather than `min-w-0`: below that the two
                  pickers stop shrinking and the row wraps, so the placeholder
                  ("Provider") stays readable instead of collapsing to a sliver.
                */}
                <div ref={providerAnchor} className="min-w-28 max-w-40 flex-1">
                  <Combobox
                    items={activeAccounts.map((account: any) => account.provider)}
                    value={provider}
                    onValueChange={(v) => { setProvider(v ?? ""); setModel(""); }}
                    itemToStringLabel={(id) => providerLabels[toUrlName(String(id))] ?? String(id)}
                    autoHighlight
                  >
                    <ComboboxInput placeholder="Provider" className="w-full">
                      {provider && (() => {
                        const urlName = toUrlName(provider)
                        const logo = providerLogos[urlName]
                        if (!logo) return null
                        return (
                          <InputGroupAddon>
                            <img
                              src={logo}
                              alt=""
                              className="h-4 w-4 object-contain dark:grayscale dark:brightness-0 dark:invert"
                            />
                          </InputGroupAddon>
                        )
                      })()}
                    </ComboboxInput>
                    <ComboboxContent className="w-40" anchor={providerAnchor.current}>
                      <ComboboxEmpty>No providers found.</ComboboxEmpty>
                      <ComboboxList>
                        {(item: any) => {
                          const urlName = toUrlName(item)
                          return (
                            <ComboboxItem key={item} value={item}>
                              {providerLogos[urlName] && (
                                <img
                                  src={providerLogos[urlName]}
                                  alt=""
                                  className="h-4 w-4 object-contain dark:grayscale dark:brightness-0 dark:invert"
                                />
                              )}
                              {providerLabels[urlName] ?? item}
                            </ComboboxItem>
                          )
                        }}
                      </ComboboxList>
                    </ComboboxContent>
                  </Combobox>
                </div>
                {/*
                  The wrapper is the flex item (same shape as the provider
                  picker above) and carries the floor/cap: `flex-1` gives it a
                  zero basis, so its `min-w-28` (not `w-44`) is what decides how
                  the row breaks; `max-w-44` keeps it at its old width when
                  there is room.

                  While the user is composing on a phone the whole picker
                  collapses (`max-md:hidden`) instead of wrapping under the
                  keyboard; it comes back as soon as the box is empty and
                  unfocused, so the model is still changeable from a phone.
                */}
                <div className={cn("min-w-28 max-w-44 flex-1", composerCompact && "max-md:hidden")}>
                  <Combobox
                    items={models}
                    value={model}
                    onValueChange={(v) => setModel(v ?? "")}
                    disabled={!provider || models.length === 0}
                    autoHighlight
                    // The input and the typeahead both use this, but item filtering
                    // matches on the rendered text, so typing the name narrows the
                    // list while the selected value stays the id sent to the API.
                    itemToStringLabel={modelLabel}
                  >
                    <ComboboxInput placeholder={models.length === 0 ? "No models" : "Model"} className="w-full" />
                    <ComboboxContent className="w-72">
                      <ComboboxEmpty>No models found.</ComboboxEmpty>
                      <ComboboxList>
                        {(item: any) => (
                          <ComboboxItem key={item} value={item}>
                            <span className="truncate">{modelLabel(item)}</span>
                          </ComboboxItem>
                        )}
                      </ComboboxList>
                    </ComboboxContent>
                  </Combobox>
                </div>
                {/*
                  Actions, kept together as one group.

                  `shrink-0` here is deliberate: the pickers to its left shrink and
                  wrap, but Send must never be squeezed, because a half-drawn Send
                  button is worse than a second row.
                */}
                <div className="flex shrink-0 items-center gap-1.5">
                  {/*
                    Attachments.

                    A hidden `<input type="file">` driven by a button, which is the
                    only reliable way to style a file picker and the only way to
                    clear its value (so picking the SAME file twice still fires).
                  */}
                  <input
                    ref={fileInputRef}
                    type="file"
                    multiple
                    accept=".pdf,.docx,.txt,.md,.json,.csv,.html,.htm,.png,.jpg,.jpeg,.gif,.webp,application/pdf,image/*,text/*"
                    className="hidden"
                    onChange={async (e) => {
                      const picked = Array.from(e.target.files ?? [])
                      // Reset immediately so re-picking the same file re-fires change.
                      e.target.value = ""
                      if (picked.length === 0) return

                      const added: PendingFile[] = []
                      for (const file of picked) {
                        if (file.size > MAX_FILE_BYTES) {
                          toast.error(`"${file.name}" is ${formatBytes(file.size)}; the limit is 20 MB.`)
                          continue
                        }
                        try {
                          added.push({
                            id: `file-${Date.now()}-${file.name}`,
                            name: file.name,
                            size: file.size,
                            data: await readAsBase64(file),
                          })
                        } catch (err: any) {
                          toast.error(err?.message ?? `Could not read "${file.name}".`)
                        }
                      }
                      if (added.length) setPendingFiles((prev) => [...prev, ...added])
                    }}
                  />
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    className="h-7 px-2"
                    onClick={() => fileInputRef.current?.click()}
                    title="Attach files (PDF, DOCX, images, text)"
                  >
                    <Paperclip className="size-4" />
                    <span className="sr-only">Attach files</span>
                  </Button>
                  <InputGroupButton
                    type="submit"
                    variant="default"
                    size="sm"
                    aria-label="Send"
                    /*
                     * Enabled for a slash command with no provider chosen, since
                     * commands are handled locally and never reach a model. A plain
                     * message still requires a provider — `handleSubmit` enforces it.
                     */
                    disabled={
                      isStreaming ||
                      (!parseSlash(input) &&
                        (!input.trim() && pendingFiles.length === 0 ? true : !provider || !model))
                    }
                  >
                    <Send className="h-4 w-4" />
                    <span className="hidden @2xl/composer:inline">Send</span>
                  </InputGroupButton>
                </div>
              </InputGroupAddon>
            </InputGroup>
          </form>

          {/*
            Commands menu, deliberately OUTSIDE the `<form>` and outside
            `<InputGroup>`.

            Inside the input group's addon this threw `Base UI error #31` on open
            and took the whole React root with it — every row vanished and the app
            went blank. The identical markup works elsewhere in the app (the Models
            table's Columns menu opens fine), so the fault is the nesting:
            `InputGroupAddon` already manages focus and popups, and a Menu inside it
            came apart when it opened.

            Outside the form also keeps its button from ever acting as a submit,
            which is the correct behaviour for a menu trigger regardless.
          */}
          {/* `pr-2.5` matches the control row's own `px-2.5`, so the trigger lines
              up under Send instead of hanging off the composer's right edge. */}
          <div className="mt-1 flex justify-end pr-2.5">
            <DropdownMenu>
              <DropdownMenuTrigger render={<Button type="button" variant="ghost" size="sm" className="h-7 px-2" />}>
                <Plus className="size-4" />
                <span className="sr-only">Commands</span>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end" className="w-60">
                {/*
                  `DropdownMenuGroup` is REQUIRED around a label + its items.

                  `DropdownMenuLabel` is a group part: it reads
                  `MenuGroupContext` to associate itself with the items it
                  describes, and outside a group it throws
                  "MenuGroupContext is missing", which base-ui reports in
                  production as the opaque "Base UI error #31" and which took
                  down the entire React root. The menu would not open at all.

                  Every other menu in this app either wraps its label in a group
                  or has no label, which is why none of them hit this.
                */}
                <DropdownMenuGroup>
                  <DropdownMenuLabel className="text-xs text-muted-foreground">
                    Commands
                  </DropdownMenuLabel>
                  {/* Every child is a real Menu part — base-ui's Menu expects
                      menu primitives here, not arbitrary elements. */}
                  <DropdownMenuItem className="gap-2 text-xs" onClick={() => setShowHelp(true)}>
                    <Slash className="size-3.5" />
                    Slash commands
                    <DropdownMenuShortcut>/help</DropdownMenuShortcut>
                  </DropdownMenuItem>
                  <DropdownMenuItem className="gap-2 text-xs" onClick={startNewConversation}>
                    <MessageSquarePlus className="size-3.5" />
                    New conversation
                    <DropdownMenuShortcut>/new</DropdownMenuShortcut>
                  </DropdownMenuItem>
                  <DropdownMenuItem
                    className="gap-2 text-xs"
                    onClick={() => toggleSidebar()}
                  >
                    <HistoryIcon className="size-3.5" />
                    Toggle history
                    <DropdownMenuShortcut>/history</DropdownMenuShortcut>
                  </DropdownMenuItem>
                  <DropdownMenuItem className="gap-2 text-xs" onClick={() => setSettingsOpen(true)}>
                    <Settings2 className="size-3.5" />
                    Conversation settings
                    <DropdownMenuShortcut>/settings</DropdownMenuShortcut>
                  </DropdownMenuItem>
                </DropdownMenuGroup>

                {/* Saved prompts, as a submenu so the menu does not become a wall
                    of prompt titles once a few are stored. */}
                <DropdownMenuSeparator />
                <DropdownMenuGroup>
                  <DropdownMenuLabel className="text-xs text-muted-foreground">
                    Saved prompts
                  </DropdownMenuLabel>
                  {(prompts ?? []).length === 0 ? (
                    <DropdownMenuItem disabled className="gap-2 text-xs">
                      <BookMarked className="size-3.5" />
                      None saved yet
                    </DropdownMenuItem>
                  ) : (
                    (prompts ?? []).map((p: { id: string; title: string; body: string }) => (
                      <DropdownMenuItem
                        key={p.id}
                        className="gap-2 text-xs"
                        onClick={() => setInput((prev) => (prev ? `${prev}\n\n${p.body}` : p.body))}
                        title={p.body.slice(0, 120)}
                      >
                        <BookMarked className="size-3.5 shrink-0" />
                        <span className="truncate">{p.title}</span>
                      </DropdownMenuItem>
                    ))
                  )}
                  <DropdownMenuItem
                    className="gap-2 text-xs"
                    onClick={() => {
                      const body = input.trim()
                      if (!body) {
                        toast.error("Type the prompt in the composer first, then save it.")
                        return
                      }
                      const title = body.length > 40 ? `${body.slice(0, 40)}…` : body
                      createPrompt.mutate({ title, body })
                    }}
                  >
                    <Plus className="size-3.5" />
                    Save current text as a prompt
                  </DropdownMenuItem>
                </DropdownMenuGroup>
              </DropdownMenuContent>
            </DropdownMenu>
          </div>

        {/* ─── /help overlay ─────────────────────────────────────── */}
        <Dialog open={showHelp} onOpenChange={setShowHelp}>
          <DialogContent className="sm:max-w-lg">
            <DialogHeader>
              <DialogTitle>Commands</DialogTitle>
              <DialogDescription>
                Type these into the composer. They run locally. They are controls, not messages
                sent to the model.
              </DialogDescription>
            </DialogHeader>
            <div className="space-y-1">
              {SLASH_COMMANDS.map((cmd) => (
                <div key={cmd.name} className="flex items-center gap-3 rounded-md px-2 py-1.5 text-sm">
                  <code className="rounded bg-muted px-1.5 py-0.5 font-mono text-xs">/{cmd.name}</code>
                  <span className="text-muted-foreground">{cmd.description}</span>
                </div>
              ))}
            </div>

            {/*
              The roadmap, plainly labelled as not-yet-working.

              `opacity-60` and a heading that says "coming soon" rather than
              showing these as disabled menu items: inside a list of real
              commands, a greyed entry still reads as a broken command.
            */}
            <div className="mt-4 border-t pt-4">
              <div className="mb-2 text-xs font-medium text-muted-foreground">Coming soon</div>
              <div className="space-y-1.5">
                {COMING_SOON.map((item) => (
                  <div key={item.title} className="flex items-baseline gap-2 text-xs opacity-60">
                    <span className="font-medium">{item.title}</span>
                    <span className="text-muted-foreground">{item.description}</span>
                  </div>
                ))}
              </div>
            </div>
          </DialogContent>
        </Dialog>

        {/* ─── per-conversation settings ─────────────────────────── */}
        <ConversationSettings
          open={settingsOpen}
          onOpenChange={setSettingsOpen}
          conversationId={conversationId}
          conversation={conversation ?? null}
        />
    </div>
  )
}

