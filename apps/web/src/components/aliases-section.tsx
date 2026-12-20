/**
 * Model aliases: a stable name a client can send instead of a real model id.
 *
 * Rows are READ-ONLY here and editing happens in a responsive sheet - a drawer on a
 * phone, a dialog on a desktop. The previous layout was a grid of live inputs per row,
 * which on a phone became four fields stacked per alias and no visible boundary
 * between one alias and the next.
 *
 * The list is still saved as a whole (`PUT /system/aliases`), so an edit cannot
 * half-apply: the sheet edits a DRAFT row, and the section's Save writes the array.
 * That is also why the section carries an "Unsaved changes" badge rather than saving
 * on every keystroke.
 */
import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Pencil, Plus, Tag, Trash2 } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { ListSkeleton } from "@/components/loading-skeletons";
import { Switch } from "@/components/ui/switch";
import {
  ResponsiveDialog,
  ResponsiveDialogContent,
  ResponsiveDialogFooter,
  ResponsiveDialogHeader,
  ResponsiveDialogTitle,
} from "@/components/ui/responsive-dialog";
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "@/components/ui/empty";
import { Section, SectionHeader } from "@/components/section";
import api from "@/lib/api";
import { toast } from "@/lib/notify";

interface Alias {
  alias: string;
  target: string;
  provider: string | null;
  description: string | null;
  enabled: boolean;
}

interface AliasPayload {
  aliases: Alias[];
  models: { id: string; name: string; provider: string }[];
  providers: string[];
}

/** A `null` provider means "any capable provider"; a Select cannot carry `null` as a value. */
const ANY_PROVIDER = "any";

/** What the sheet is editing: a new row, or the row at `index`. */
type Editing = { index: number | null };

export function AliasesSection({ className }: { className?: string }) {
  const qc = useQueryClient();
  const { data, isLoading, isError } = useQuery({
    queryKey: ["aliases"],
    queryFn: () => api.get("/system/aliases").then((r) => r.data.data as AliasPayload),
  });
  const [draft, setDraft] = useState<Alias[] | null>(null);
  const [editing, setEditing] = useState<Editing | null>(null);

  const rows = draft ?? data?.aliases ?? [];
  const dirty = draft !== null;

  const save = useMutation({
    mutationFn: (aliases: Alias[]) => api.put("/system/aliases", { aliases }).then((r) => r.data),
    onSuccess: (result: any) => {
      const unknown = result?.data?.unknownTargets ?? [];
      if (unknown.length > 0) {
        // Saved, but flagged: the catalog is a snapshot that lags, and refusing the
        // save would make the feature useless for a model added this morning.
        toast.warning(`Saved. The catalog has no price for: ${unknown.join(", ")}`);
      } else {
        toast.success("Aliases saved");
      }
      setDraft(null);
      qc.invalidateQueries({ queryKey: ["aliases"] });
    },
    onError: (err: any) => toast.error(err.response?.data?.error?.message ?? err.message),
  });

  const update = (index: number, patch: Partial<Alias>) => {
    const next = [...rows];
    next[index] = { ...next[index], ...patch };
    setDraft(next);
  };

  const apply = (index: number | null, value: Alias) =>
    setDraft(index === null ? [...rows, value] : rows.map((row, i) => (i === index ? value : row)));

  return (
    <Section className={className}>
      <SectionHeader
        title="Model aliases"
        meta={dirty ? <Badge variant="secondary">Unsaved changes</Badge> : null}
        actions={
          <div className="flex items-center gap-2">
            <Button variant="outline" size="sm" onClick={() => setEditing({ index: null })}>
              <Plus className="size-3.5" />
              Add alias
            </Button>
            {dirty ? (
              <>
                <Button size="sm" onClick={() => save.mutate(rows)} disabled={save.isPending}>
                  {save.isPending ? "Saving..." : "Save aliases"}
                </Button>
                <Button
                  variant="ghost"
                  size="sm"
                  onClick={() => setDraft(null)}
                  disabled={save.isPending}
                >
                  Discard
                </Button>
              </>
            ) : null}
          </div>
        }
      />

      {isError ? (
        <p className="text-sm text-destructive">Could not load aliases.</p>
      ) : isLoading ? (
        <ListSkeleton rows={3} leading="none" trailing="actions" />
      ) : rows.length === 0 ? (
        /*
         * No second "Add alias" button here: the header already has one, two buttons
         * for the same action 200px apart is what made this page look unplanned.
         */
        <Empty className="w-full border py-12">
          <EmptyHeader>
            <EmptyMedia variant="icon">
              <Tag className="size-4" />
            </EmptyMedia>
            <EmptyTitle>No aliases yet</EmptyTitle>
            <EmptyDescription>
              A client can then send "model": "fast" instead of a provider's id.
            </EmptyDescription>
          </EmptyHeader>
        </Empty>
      ) : (
        <div className="divide-y divide-border overflow-hidden rounded-xl border bg-card">
          {rows.map((row, i) => (
            <div key={i} className="flex items-center gap-2 px-3 py-2.5">
              <div className="min-w-0 flex-1">
                <div className="flex min-w-0 flex-wrap items-baseline gap-x-2 gap-y-0.5">
                  <span className="font-mono text-sm font-medium">{row.alias || "unnamed"}</span>
                  <span aria-hidden className="text-xs text-muted-foreground">
                    →
                  </span>
                  <span className="min-w-0 truncate font-mono text-xs text-muted-foreground">
                    {row.target || "no target"}
                  </span>
                </div>
                <div className="mt-1 flex flex-wrap items-center gap-1.5">
                  <Badge variant="outline" className="text-[11px]">
                    {row.provider ?? "Any provider"}
                  </Badge>
                </div>
              </div>
              <Switch
                checked={row.enabled}
                onCheckedChange={(checked) => update(i, { enabled: checked })}
                aria-label={`Enable alias ${row.alias || i + 1}`}
              />
              <Button
                variant="ghost"
                size="icon-sm"
                onClick={() => setEditing({ index: i })}
                aria-label={`Edit alias ${row.alias || i + 1}`}
              >
                <Pencil className="size-3.5" />
              </Button>
              <Button
                variant="ghost"
                size="icon-sm"
                onClick={() => setDraft(rows.filter((_, index) => index !== i))}
                aria-label={`Delete alias ${row.alias || i + 1}`}
              >
                <Trash2 className="size-3.5" />
              </Button>
            </div>
          ))}
        </div>
      )}

      {editing ? (
        <AliasEditor
          key={editing.index ?? "new"}
          initial={editing.index === null ? null : rows[editing.index]}
          models={data?.models ?? []}
          providers={data?.providers ?? []}
          onCancel={() => setEditing(null)}
          onApply={(value) => {
            apply(editing.index, value);
            setEditing(null);
          }}
        />
      ) : null}
    </Section>
  );
}

const EMPTY_ALIAS: Alias = { alias: "", target: "", provider: null, description: null, enabled: true };

/**
 * The alias form, in a responsive sheet.
 *
 * No snap points: three fields are shorter than half a screen, so the sheet opens at
 * its content height and stops where it is. A stop at 60% would be a second place for
 * the same form to sit, with nothing gained by dragging between them.
 *
 * The form is seeded on mount and the component is keyed by the row index, so opening
 * a different alias can never show the previous one's values.
 */
function AliasEditor({
  initial,
  models,
  providers,
  onCancel,
  onApply,
}: {
  initial: Alias | null;
  models: AliasPayload["models"];
  providers: string[];
  onCancel: () => void;
  onApply: (value: Alias) => void;
}) {
  const [form, setForm] = useState<Alias>(initial ?? EMPTY_ALIAS);
  const set = (patch: Partial<Alias>) => setForm((prev) => ({ ...prev, ...patch }));
  const listId = "alias-model-suggestions";

  const submit = () => {
    if (!form.alias.trim() || !form.target.trim()) {
      toast.error("An alias needs a name and a target");
      return;
    }
    onApply({
      ...form,
      alias: form.alias.trim(),
      target: form.target.trim(),
      provider: form.provider === ANY_PROVIDER ? null : form.provider,
    });
  };

  return (
    <ResponsiveDialog open onOpenChange={(open) => !open && onCancel()}>
      <ResponsiveDialogContent className="sm:max-w-md">
        <ResponsiveDialogHeader>
          <ResponsiveDialogTitle>{initial ? "Edit alias" : "Add alias"}</ResponsiveDialogTitle>
        </ResponsiveDialogHeader>

        {/* The body pads for the drawer and not for the dialog, which already does. */}
        <div className="min-h-0 flex-1 overflow-x-hidden overflow-y-auto px-4 pt-3 pb-4 sm:-mx-2 sm:px-2 sm:pt-0 sm:pb-0">
          <div className="grid gap-3">
            <div className="grid gap-1.5">
              <Label htmlFor="alias-name">Alias</Label>
              <Input
                id="alias-name"
                value={form.alias}
                placeholder="fast"
                onChange={(e) => set({ alias: e.target.value })}
                className="font-mono"
              />
            </div>

            <div className="grid gap-1.5">
              <Label htmlFor="alias-target">Target model</Label>
              <Input
                id="alias-target"
                value={form.target}
                placeholder="qwen3.8-flash"
                list={listId}
                onChange={(e) => set({ target: e.target.value })}
                className="font-mono"
              />
              <datalist id={listId}>
                {models.map((model) => (
                  <option key={`${model.provider}:${model.id}`} value={model.id}>
                    {model.provider} · {model.name}
                  </option>
                ))}
              </datalist>
            </div>

            <div className="grid gap-1.5">
              <Label>Pin to provider</Label>
              <Select
                items={[
                  { value: ANY_PROVIDER, label: "Any capable provider" },
                  ...providers.map((p) => ({ value: p, label: p })),
                ]}
                value={form.provider ?? ANY_PROVIDER}
                onValueChange={(value) =>
                  set({ provider: value == null || value === ANY_PROVIDER ? null : value })
                }
              >
                <SelectTrigger className="w-full">
                  <SelectValue placeholder="Any capable provider" />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value={ANY_PROVIDER}>Any capable provider</SelectItem>
                  {providers.map((p) => (
                    <SelectItem key={p} value={p}>
                      {p}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
          </div>
        </div>

        <ResponsiveDialogFooter>
          <Button variant="outline" onClick={onCancel}>
            Cancel
          </Button>
          <Button onClick={submit}>{initial ? "Apply" : "Add"}</Button>
        </ResponsiveDialogFooter>
      </ResponsiveDialogContent>
    </ResponsiveDialog>
  );
}
