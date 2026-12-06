/**
 * The Archive: chats that left the sidebar but were not deleted.
 *
 * Two filters and a search box, which is the whole page - an archive is a place you go
 * looking for something specific, so the controls are the layout rather than a toolbar
 * above one.
 *
 * The search runs on the SERVER (`?search=`), because the reason to search an archive is
 * to reach a thread that scrolling cannot: a client-side filter over the first page would
 * look identical and then silently miss the old chat.
 */
import { useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Archive, RotateCcw, Search, Trash2 } from "lucide-react";
import api from "@/lib/api";
import { toast } from "@/lib/notify";
import { useConversations, useFolders, useUpdateConversation } from "@/hooks/useConversations";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Input } from "@/components/ui/input";
import { Skeleton } from "@/components/ui/skeleton";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import {
  Empty,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from "@/components/ui/empty";

const SORTS = [
  { value: "updated", label: "Updated" },
  { value: "created", label: "Created" },
  { value: "title", label: "A-Z" },
] as const;

const ALL_PROJECTS = "all";
const UNFILED = "none";

export default function ArchivePage() {
  const qc = useQueryClient();
  const [search, setSearch] = useState("");
  const [sort, setSort] = useState<"updated" | "created" | "title">("updated");
  const [folder, setFolder] = useState<string>(ALL_PROJECTS);

  const { data: rows, isLoading, isError } = useConversations({
    archived: true,
    search,
    sort,
    ...(folder === ALL_PROJECTS ? {} : { folder }),
  });
  const { data: folders } = useFolders();
  const update = useUpdateConversation();

  const folderItems = [
    { value: ALL_PROJECTS, label: "All projects" },
    { value: UNFILED, label: "Unfiled" },
    ...(folders ?? []).map((f) => ({ value: f.id, label: f.name })),
  ];
  const folderName = (id: string | null) =>
    id ? ((folders ?? []).find((f) => f.id === id)?.name ?? "Project") : "Unfiled";

  /*
   * Removing an archived chat is a real delete with no undo, so it asks. A single
   * `confirm` is enough here: the page is a list of things the user already decided not
   * to see, and a dialog per row would be heavier than the action.
   */
  const remove = useMutation({
    mutationFn: (id: string) => api.delete(`/conversations/${id}`).then((r) => r.data),
    onSuccess: () => {
      toast.success("Chat deleted");
      qc.invalidateQueries({ queryKey: ["conversations"] });
    },
    onError: (err: any) => toast.error(err?.response?.data?.error?.message ?? err?.message),
  });

  const restore = (id: string) =>
    update.mutate(
      { id, archived: false },
      {
        onSuccess: () => toast.success("Restored to the sidebar"),
        onError: (err: any) => toast.error(err?.response?.data?.error?.message ?? err?.message),
      },
    );

  return (
    <div className="w-full space-y-4">
      {/*
        The same filter row the Models page uses, because it is the app's own idiom for
        "search plus two selects" and this page had invented a third one: a `rounded-full`
        input with a hand-positioned icon and selects whose triggers carried glyphs. shadcn's
        `Select` is a label and a chevron - putting an icon inside the trigger made the closed
        control read as three parts where the rest of the app shows one.
      */}
      <div className="flex flex-wrap items-center gap-2">
        {/*
          No `max-w`: the row had a capped search and two fixed selects, so on a wide window
          a third of the row was empty. It now takes whatever the selects leave, which is
          what "search the archive" wants.
        */}
        <div className="relative min-w-0 flex-1 basis-48">
          <Search className="pointer-events-none absolute start-2.5 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground" />
          <Input
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="Search archived chats"
            aria-label="Search archived chats"
            className="h-8 w-full ps-8"
          />
        </div>

        <Select
          items={[...SORTS]}
          value={sort}
          onValueChange={(v) => v && setSort(v as typeof sort)}
        >
          <SelectTrigger className="h-8 w-36 shrink-0" aria-label="Sort by">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {SORTS.map((option) => (
              <SelectItem key={option.value} value={option.value}>
                {option.label}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>

        <Select items={folderItems} value={folder} onValueChange={(v) => v && setFolder(v)}>
          <SelectTrigger className="h-8 w-40 shrink-0" aria-label="Filter by project">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {folderItems.map((item) => (
              <SelectItem key={item.value} value={item.value}>
                {item.label}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </div>

      {isError ? (
        <p className="py-8 text-center text-sm text-muted-foreground">Could not load archived chats.</p>
      ) : isLoading ? (
        <div className="space-y-1">
          {Array.from({ length: 6 }).map((_, i) => (
            <Skeleton key={i} className="h-12 w-full rounded-lg" />
          ))}
        </div>
      ) : (rows ?? []).length === 0 ? (
        <Empty className="w-full border py-12">
          <EmptyHeader>
            <EmptyMedia variant="icon">
              <Archive className="size-4" />
            </EmptyMedia>
            <EmptyTitle>{search ? "Nothing matches" : "Nothing archived"}</EmptyTitle>
            <EmptyDescription>
              {search
                ? "No archived chat mentions that."
                : "Archiving a chat from its menu moves it here instead of deleting it."}
            </EmptyDescription>
          </EmptyHeader>
        </Empty>
      ) : (
        <ul className="divide-y divide-border overflow-hidden rounded-xl border bg-card">
          {(rows ?? []).map((row) => (
            <li key={row.id} className="flex items-center gap-3 px-3 py-2.5">
              <div className="min-w-0 flex-1">
                <p className="truncate text-sm font-medium">{row.title}</p>
                <p className="truncate text-[11px] text-muted-foreground">
                  {new Date(row.updatedAt).toLocaleDateString("en-US", {
                    month: "short",
                    day: "numeric",
                    year: "numeric",
                  })}
                  <span className="px-1 text-muted-foreground/40">·</span>
                  {row.messageCount} message{row.messageCount === 1 ? "" : "s"}
                </p>
              </div>

              <Badge variant="outline" className="hidden shrink-0 text-[11px] sm:inline-flex">
                {folderName(row.folderId)}
              </Badge>

              <div className="flex shrink-0 items-center gap-0.5">
                <Button
                  variant="ghost"
                  size="icon-sm"
                  title="Restore to the sidebar"
                  aria-label={`Restore ${row.title}`}
                  onClick={() => restore(row.id)}
                  disabled={update.isPending}
                >
                  <RotateCcw className="size-3.5" />
                </Button>
                <Button
                  variant="ghost"
                  size="icon-sm"
                  className="text-destructive"
                  title="Delete permanently"
                  aria-label={`Delete ${row.title}`}
                  onClick={() => {
                    if (confirm(`Delete "${row.title}" permanently?`)) remove.mutate(row.id);
                  }}
                >
                  <Trash2 className="size-3.5" />
                </Button>
              </div>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
