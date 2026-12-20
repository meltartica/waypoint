/**
 * The model catalogue as compact rows instead of an eight-column table.
 *
 * The table asked for 900px of minimum width, so on a phone it showed the model and
 * the provider and scrolled the other six columns off the side. Everything that
 * actually differs between two models - price in, price out, what it can read or
 * write - was in the hidden part.
 *
 * Two lines per model instead: identity on the first, the facts on the second, with
 * the provider joining the identity line only once the row is wide enough to hold it
 * (`@container/model`, not the viewport: the same row is narrow beside an open
 * sidebar and wide beside a collapsed one).
 *
 * Sorting went with the table. The catalogue's useful order is "the one I am looking
 * for", which is what the search box and the provider filter already answer.
 */
import { useEffect, useState, type ReactNode } from "react";
import {
  AudioLines,
  Brain,
  Check,
  ChevronLeft,
  ChevronRight,
  Copy,
  Eye,
  FileText,
  Image as ImageIcon,
  Video,
  Wrench,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { ScrollArea } from "@/components/ui/scroll-area";
import { Switch } from "@/components/ui/switch";
import { providerLabels, providerLogos, toUrlName } from "@/pages/Providers";
import { remoteLogo } from "@/lib/logos";
import { splitFreeName } from "@/lib/model-display";
import type { CatalogModelRow } from "@/hooks/useApi";
import { toast } from "@/lib/notify";

/**
 * Cost is USD per 1M tokens; a missing rate renders as "-", never as $0. A rate that
 * is genuinely zero is labelled free.
 */
function price(value: string | undefined): string {
  if (value === undefined) return "-";
  const n = Number.parseFloat(value);
  if (!Number.isFinite(n)) return "-";
  if (n === 0) return "Free";
  // Sub-cent rates (cache reads are often $0.003) need more than 2 decimals.
  return n < 0.01 ? `$${n.toFixed(3)}` : `$${n.toFixed(2)}`;
}

/**
 * Capability icons for one model.
 *
 * Each flag comes from the models.dev config; absence means the catalog does not
 * advertise the capability, which is reported by showing no icon rather than a
 * negative mark. All declared flags render - a "+2" chip gives no way to tell
 * whether the hidden two are pdf/video or something irrelevant.
 */
export function modelCapabilities(
  row: CatalogModelRow,
  hideReasoning?: boolean,
): { label: string; icon: ReactNode }[] {
  const input = row.modalities?.input ?? [];
  const output = row.modalities?.output ?? [];
  const accepts = (m: string) => input.includes(m);

  return [
    {
      label: "Reasoning",
      active: row.reasoning && !hideReasoning,
      icon: <Brain className="size-3.5" />,
    },
    { label: "Tool calling", active: row.toolCall, icon: <Wrench className="size-3.5" /> },
    {
      label: "Image input",
      active: accepts("image") || row.attachment,
      icon: <Eye className="size-3.5" />,
    },
    { label: "PDF input", active: accepts("pdf"), icon: <FileText className="size-3.5" /> },
    { label: "Audio input", active: accepts("audio"), icon: <AudioLines className="size-3.5" /> },
    { label: "Video input", active: accepts("video"), icon: <Video className="size-3.5" /> },
    {
      label: "Image output",
      active: output.includes("image"),
      icon: <ImageIcon className="size-3.5" />,
    },
    { label: "Audio output", active: output.includes("audio"), icon: <AudioLines className="size-3.5" /> },
  ]
    .filter((flag) => flag.active)
    .map(({ label, icon }) => ({ label, icon }));
}

function Features({ row, hideReasoning }: { row: CatalogModelRow; hideReasoning?: boolean }) {
  const flags = modelCapabilities(row, hideReasoning);

  if (flags.length === 0) return null;

  return (
    <span className="flex items-center gap-1">
      {flags.map((flag) => (
        <span
          key={flag.label}
          role="img"
          aria-label={flag.label}
          title={flag.label}
          className="box-border flex size-5 items-center justify-center rounded-[4px] text-muted-foreground shadow-[inset_0_0_0_0.5px_var(--border)]"
        >
          {flag.icon}
        </span>
      ))}
    </span>
  );
}

/**
 * One cost, as a chip: the word, then the figure.
 *
 * The first version abbreviated the labels to fit four chips on one line - `IN`,
 * `OUT`, `CACHE $0.02 / $0.25` - and that trade was wrong twice over. `IN` and `OUT`
 * mean nothing on their own, and one `CACHE` chip holding two rates ("read / write",
 * in that order, unlabelled) asked the reader to remember which was which. Spelling
 * the words out costs a second line when the row is narrow, which is the cheaper of
 * the two costs.
 */
function PriceChip({ label, value, title }: { label: string; value: string; title?: string }) {
  return (
    <span
      title={title}
      className="inline-flex items-baseline gap-1 rounded-md bg-muted/60 px-1.5 py-0.5"
    >
      <span className="text-[11px] text-muted-foreground">{label}</span>
      <span className="text-xs font-medium text-foreground tabular-nums">{value}</span>
    </span>
  );
}

/**
 * The thinking levels a model accepts, when it has any this gateway forwards.
 *
 * `reasoning: true` alone says "this model thinks"; it does not say what a caller can
 * ask for. These are the `reasoning_effort` values from models.dev, already filtered to
 * the ones `POST /v1/chat/completions` passes on, so the chip is a list of knobs that
 * actually work.
 */
function EffortChip({ levels }: { levels: string[] }) {
  if (levels.length === 0) return null;
  return (
    <span
      title={`Accepts reasoning_effort: ${levels.join(", ")}`}
      className="inline-flex items-center gap-1 rounded-md bg-muted/60 px-1.5 py-0.5"
    >
      <Brain className="size-3 text-muted-foreground" />
      <span className="text-[11px] text-muted-foreground">Thinking</span>
      <span className="text-xs font-medium text-foreground">{levels.join(" · ")}</span>
    </span>
  );
}

/** The model id, click to copy. The id is what a client actually sends. */
/** The routable id, copyable. Exported because the detail sheet shows the same thing. */
export function ModelId({ id }: { id: string }) {
  const [copied, setCopied] = useState(false);

  return (
    <button
      type="button"
      title={`Copy ${id}`}
      onClick={() =>
        navigator.clipboard
          .writeText(id)
          .then(() => {
            setCopied(true);
            setTimeout(() => setCopied(false), 2000);
          })
          .catch(() => toast.error("Could not access the clipboard"))
      }
      className="inline-flex min-w-0 items-center gap-1 rounded font-mono text-xs text-muted-foreground transition-colors hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/50 focus-visible:outline-none"
    >
      <span className="truncate">{id}</span>
      {copied ? <Check className="size-3 shrink-0" /> : <Copy className="size-3 shrink-0" />}
    </button>
  );
}

function ModelRow({
  row,
  onToggle,
  onOpen,
  busy,
}: {
  row: CatalogModelRow;
  onToggle: (enabled: boolean) => void;
  /** Opens the detail drawer. The row body is the target; the switch keeps its own hit area. */
  onOpen: () => void;
  busy: boolean;
}) {
  const urlName = toUrlName(row.provider);
  // Bundled mark, else the gateway's cache of models.dev's. See `lib/logos.ts`.
  const logo = providerLogos[urlName] ?? remoteLogo(urlName);
  const provider = providerLabels[urlName] ?? row.provider;
  const shownName = splitFreeName(row.name);

  return (
    <div
      className={`@container/model group/model flex items-start gap-3 border-b px-3 py-2.5 transition-colors last:border-0 hover:bg-accent/40 ${
        row.enabled ? "" : "opacity-55"
      }`}
      onClick={onOpen}
      role="button"
      tabIndex={0}
      onKeyDown={(event) => {
        // Enter and Space, because a div with role=button owes the keyboard the same affordance.
        if (event.key === "Enter" || event.key === " ") {
          event.preventDefault();
          onOpen();
        }
      }}
    >
      {logo ? (
        <img
          src={logo}
          alt=""
          className="mt-0.5 size-4 shrink-0 object-contain dark:grayscale dark:brightness-0 dark:invert"
        />
      ) : (
        <span className="mt-0.5 size-4 shrink-0" aria-hidden />
      )}

      <div className="min-w-0 flex-1">
        <div className="flex min-w-0 items-baseline gap-2">
          <span className="min-w-0 truncate text-sm font-medium">{shownName.name}</span>
          {shownName.free ? (
            <Badge variant="secondary" className="shrink-0 px-1 text-[10px] font-normal">
              Free
            </Badge>
          ) : null}
        </div>

        {/*
          Identity line: the id (copyable) and the provider as ONE item, so the dot
          separator cannot survive on its own when the pair wraps to a second line.
        */}
        <div className="mt-0.5 flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5 text-xs text-muted-foreground">
          <ModelId id={row.id} />
          <span className="min-w-0 truncate">· {provider}</span>
        </div>

        {/*
          Figures line. Every rate is its own chip, which is what makes them readable:
          a run of muted text at 12px read as one sentence. All four are shown at every
          width - the cache rates were hidden below 32rem, which is exactly the width
          they were least discoverable at.
        */}
        <div className="mt-1 flex flex-wrap items-center gap-1">
          <PriceChip label="Input" value={price(row.pricing?.prompt)} />
          <PriceChip label="Output" value={price(row.pricing?.completion)} />
          <PriceChip label="Cache read" value={price(row.pricing?.cache_read)} />
          <PriceChip label="Cache write" value={price(row.pricing?.cache_write)} />
          <EffortChip levels={row.thinkingLevels ?? []} />
          <Features row={row} hideReasoning={(row.thinkingLevels ?? []).length > 0} />
        </div>
      </div>

      {/*
        What the switch governs, in one tooltip: it was the page's only unexplained control,
        and its scope is genuinely surprising - it is not a per-page filter, it changes what
        every chat user is offered and what /v1/models advertises.
      */}
      <Switch
        title={
          row.enabled
            ? `On: offered in chat to every user and listed in /v1/models. Off removes it from both.`
            : `Off: offered to nobody - not in chat, not in /v1/models.` 
        }
        checked={row.enabled}
        disabled={busy}
        aria-label={`${row.name} enabled`}
        onCheckedChange={onToggle}
        // The row body opens the details; the switch sits inside it and must not do both.
        onClick={(event) => event.stopPropagation()}
        className="mt-0.5"
      />
    </div>
  );
}

/**
 * The list, with its own pager.
 *
 * Pagination is not decoration here: the catalogue is ~230 models, and rendering
 * them all makes the scroll long enough that the aliases below it become hard to
 * reach. The page is clamped when a filter shrinks the result set, or the reader
 * would land on an empty page 7 of 2.
 */
export function ModelList({
  rows,
  onToggle,
  onOpen,
  busy,
  pageSize = 25,
}: {
  rows: CatalogModelRow[];
  onToggle: (row: CatalogModelRow, enabled: boolean) => void;
  /** Opens one model's details. The row body is the target. */
  onOpen: (row: CatalogModelRow) => void;
  busy: boolean;
  pageSize?: number;
}) {
  const [page, setPage] = useState(0);
  const pages = Math.max(1, Math.ceil(rows.length / pageSize));

  useEffect(() => {
    if (page > pages - 1) setPage(Math.max(0, pages - 1));
  }, [page, pages]);

  const start = page * pageSize;
  const visible = rows.slice(start, start + pageSize);

  return (
    <div className="@container/list flex min-h-0 flex-1 flex-col overflow-hidden rounded-xl border bg-card">
      <ScrollArea className="min-h-0 flex-1" viewportClassName="pe-2.5">
        {visible.map((row) => (
          <ModelRow
            key={`${row.provider}:${row.id}`}
            row={row}
            busy={busy}
            onToggle={(enabled) => onToggle(row, enabled)}
            onOpen={() => onOpen(row)}
          />
        ))}
      </ScrollArea>

      <div className="flex shrink-0 items-center justify-between gap-2 border-t px-3 py-2">
        <span className="text-xs text-muted-foreground tabular-nums">
          Page {page + 1} of {pages}
        </span>
        <div className="flex items-center gap-1">
          <Button
            variant="outline"
            size="icon-xs"
            onClick={() => setPage((p) => Math.max(0, p - 1))}
            disabled={page === 0}
            aria-label="Previous page"
          >
            <ChevronLeft className="size-3.5" />
          </Button>
          <Button
            variant="outline"
            size="icon-xs"
            onClick={() => setPage((p) => Math.min(pages - 1, p + 1))}
            disabled={page >= pages - 1}
            aria-label="Next page"
          >
            <ChevronRight className="size-3.5" />
          </Button>
        </div>
      </div>
    </div>
  );
}
