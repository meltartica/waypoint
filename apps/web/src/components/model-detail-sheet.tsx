/**
 * One model, in full.
 *
 * The catalogue row is deliberately dense - name, id, four rates, capability chips - and that
 * density is why it works as a list to scan. It is also why the row cannot answer the questions
 * that come next: which surfaces is it switched off on, what exactly are its context and output
 * limits, what is its family, what does a cache read cost per million. A drawer answers them
 * without a second page and without widening the row.
 *
 * A `ResponsiveDialog`, so it is a bottom sheet on a phone and a dialog on a desktop, with the
 * body as the scroller and the footer pinned (the same shape every other detail view uses).
 */
import { Brain } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import {
  ResponsiveDialog,
  ResponsiveDialogContent,
  ResponsiveDialogDescription,
  ResponsiveDialogFooter,
  ResponsiveDialogHeader,
  ResponsiveDialogTitle,
} from "@/components/ui/responsive-dialog";
import { ModelId, modelCapabilities } from "@/components/model-list";
import type { CatalogModelRow } from "@/hooks/useApi";
import { splitFreeName } from "@/lib/model-display";
import { providerLabels, toUrlName } from "@/pages/Providers";

/** Coarse money, to four decimals: a cache read is a fraction of a cent per million. */
function usd(value: string | undefined | null): string {
  if (!value) return "-";
  const number = Number(value);
  if (!Number.isFinite(number)) return "-";
  if (number === 0) return "Free";
  return `$${number < 1 ? number.toFixed(4) : number.toFixed(2)}`;
}

function tokens(value: number | null): string {
  if (!value) return "-";
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(value % 1_000_000 === 0 ? 0 : 1)}M`;
  if (value >= 1_000) return `${Math.round(value / 1_000)}K`;
  return String(value);
}

export function ModelDetailSheet({
  row,
  onClose,
  onToggle,
  busy,
}: {
  row: CatalogModelRow | null;
  onClose: () => void;
  onToggle: (surface: "api" | "chat", enabled: boolean) => void;
  busy: boolean;
}) {
  if (!row) return null;

  const provider = providerLabels[toUrlName(row.provider)] ?? row.provider;
  const isFree = !row.pricing?.prompt || Number(row.pricing.prompt) === 0;
  const shownName = splitFreeName(row.name);
  const capabilities = modelCapabilities(row);

  return (
    <ResponsiveDialog open onOpenChange={(open) => !open && onClose()}>
      <ResponsiveDialogContent className="sm:max-w-md">
        <ResponsiveDialogHeader>
          <ResponsiveDialogTitle className="flex flex-wrap items-center gap-2">
            <span className="truncate">{shownName.name}</span>
            {isFree || shownName.free ? (
              <Badge variant="secondary" className="text-[10px] font-normal">
                Free
              </Badge>
            ) : null}
            {!row.enabled ? (
              <Badge variant="secondary" className="text-[10px] font-normal">
                off
              </Badge>
            ) : null}
          </ResponsiveDialogTitle>
          <ResponsiveDialogDescription className="flex flex-wrap items-center gap-2">
            <ModelId id={row.id} />
            <span>· {provider}</span>
            {row.family ? <span>· {row.family}</span> : null}
          </ResponsiveDialogDescription>
        </ResponsiveDialogHeader>

        <div className="min-h-0 flex-1 space-y-5 overflow-x-hidden overflow-y-auto px-4 pt-3 pb-4 sm:-mx-2 sm:px-2 sm:pt-0 sm:pb-0">
          {row.description ? (
            <p className="text-sm text-pretty text-muted-foreground">{row.description}</p>
          ) : null}

          <dl className="grid grid-cols-2 gap-x-4 gap-y-3 text-sm">
            <Fact label="Context" value={tokens(row.contextWindow)} />
            <Fact label="Max output" value={tokens(row.maxOutputTokens)} />
            <Fact label="Input" value={`${usd(row.pricing?.prompt)} / 1M`} />
            <Fact label="Output" value={`${usd(row.pricing?.completion)} / 1M`} />
            <Fact label="Cache read" value={`${usd(row.pricing?.cache_read)} / 1M`} />
            <Fact label="Cache write" value={`${usd(row.pricing?.cache_write)} / 1M`} />
          </dl>

          <div className="space-y-2">
            <Label className="text-xs text-muted-foreground">Capabilities</Label>
            <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5">
              {capabilities.map((capability) => (
                <span
                  key={capability.label}
                  className="inline-flex items-center gap-1.5 text-xs text-foreground"
                >
                  <span className="box-border flex size-5 items-center justify-center rounded-[4px] text-muted-foreground shadow-[inset_0_0_0_0.5px_var(--border)]">
                    {capability.icon}
                  </span>
                  {capability.label}
                </span>
              ))}
              {row.thinkingLevels.length > 0 ? (
                <span
                  title={`Accepts reasoning_effort: ${row.thinkingLevels.join(", ")}`}
                  className="inline-flex items-center gap-1.5 text-xs"
                >
                  <span className="box-border flex size-5 items-center justify-center rounded-[4px] text-muted-foreground shadow-[inset_0_0_0_0.5px_var(--border)]">
                    <Brain className="size-3.5" />
                  </span>
                  <span className="text-muted-foreground">Thinking:</span>
                  <span className="font-medium text-foreground">
                    {row.thinkingLevels.join(" / ")}
                  </span>
                </span>
              ) : null}
            </div>
          </div>

          {/*
            The two switches, kept apart: a model can be right for agents hitting `/v1` and wrong
            for the chat sidebar. The catalogue's row switch still drives both at once.
          */}
          <div className="divide-y divide-border overflow-hidden rounded-xl border bg-card">
            <SurfaceSwitch
              label="API clients"
              hint="/v1, /v1beta, /api and /v1/models"
              checked={row.api}
              disabled={busy}
              onCheckedChange={(next) => onToggle("api", next)}
            />
            <SurfaceSwitch
              label="Chat"
              hint="The picker in the chat sidebar"
              checked={row.chat}
              disabled={busy}
              onCheckedChange={(next) => onToggle("chat", next)}
            />
          </div>
        </div>

        <ResponsiveDialogFooter>
          <Button variant="outline" onClick={onClose}>
            Close
          </Button>
        </ResponsiveDialogFooter>
      </ResponsiveDialogContent>
    </ResponsiveDialog>
  );
}

function Fact({ label, value }: { label: string; value: string }) {
  return (
    <div>
      <dt className="text-[11px] text-muted-foreground">{label}</dt>
      <dd className="font-medium tabular-nums">{value}</dd>
    </div>
  );
}

function SurfaceSwitch({
  label,
  hint,
  checked,
  disabled,
  onCheckedChange,
}: {
  label: string;
  hint: string;
  checked: boolean;
  disabled: boolean;
  onCheckedChange: (next: boolean) => void;
}) {
  return (
    <div className="flex items-center justify-between gap-3 px-3.5 py-2.5">
      <div className="min-w-0">
        <Label className="text-sm font-normal">{label}</Label>
        <p className="text-[11px] text-muted-foreground">{hint}</p>
      </div>
      <Switch checked={checked} disabled={disabled} onCheckedChange={onCheckedChange} aria-label={`${label} enabled`} />
    </div>
  );
}
