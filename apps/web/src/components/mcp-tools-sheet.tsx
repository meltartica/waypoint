/**
 * The tools one MCP server exposes, in a sheet that is a drawer on a phone and a
 * dialog on a desktop.
 *
 * `ResponsiveDialog` is the project's existing switch (Base UI `Drawer` below the
 * breakpoint, `Dialog` above it), so this file only supplies content and the snap
 * points. A phone sheet rests at half height with the tool names visible, and can be
 * pulled to near-full to read a long description - which is the reason to use a
 * drawer at all rather than a centred card the thumb cannot reach.
 *
 * The list is fetched on OPEN, not with the page: listing tools means a real
 * `initialize` + `tools/list` round trip, and for a local server that is a spawned
 * process. The count in the list row is the cached health result; this is the
 * detail behind it.
 */
import { useQuery } from "@tanstack/react-query";
import { AlertTriangleIcon, WrenchIcon } from "lucide-react";
import api from "@/lib/api";
import { MCP_TOOLS_KEY, toolParams, type McpServer, type McpTool } from "@/lib/mcp";
import { Badge } from "@/components/ui/badge";
import { StackedCardsSkeleton } from "@/components/loading-skeletons";
import { ScrollArea } from "@/components/ui/scroll-area";
import {
  ResponsiveDialog,
  ResponsiveDialogContent,
  ResponsiveDialogDescription,
  ResponsiveDialogHeader,
  ResponsiveDialogTitle,
} from "@/components/ui/responsive-dialog";

/** One tool: what it is called, what it is for, and what it takes. */
function ToolRow({ tool }: { tool: McpTool }) {
  const params = toolParams(tool.inputSchema);

  return (
    <li className="rounded-lg border p-3">
      <div className="flex items-baseline gap-2">
        <span className="truncate font-mono text-sm font-medium">{tool.name}</span>
        <span className="ms-auto shrink-0 text-xs text-muted-foreground tabular-nums">
          {params.length === 0 ? "no arguments" : `${params.length} args`}
        </span>
      </div>

      {tool.description ? (
        <p className="mt-1 text-sm/relaxed text-muted-foreground text-pretty">{tool.description}</p>
      ) : null}

      {params.length > 0 ? (
        <div className="mt-2 flex flex-wrap gap-1">
          {params.map((param) => (
            <Badge
              key={param.name}
              variant={param.required ? "secondary" : "outline"}
              className="font-mono text-[11px] font-normal"
              title={param.required ? "Required" : "Optional"}
            >
              {param.name}
              <span className="text-muted-foreground">: {param.type}</span>
            </Badge>
          ))}
        </div>
      ) : null}
    </li>
  );
}

export function McpToolsSheet({
  server,
  open,
  onOpenChange,
}: {
  server: McpServer;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const { data, isLoading, error } = useQuery({
    queryKey: [...MCP_TOOLS_KEY, server.id],
    queryFn: () => api.get(`/mcp/${server.id}/tools`).then((r) => r.data.data.tools as McpTool[]),
    // Only fetch when the sheet is actually opened, and do not retry a server that
    // is down: the error text is the answer, and a retry ladder just delays it.
    enabled: open,
    staleTime: 30_000,
    retry: false,
  });

  const tools = data ?? [];
  const message = error
    ? ((error as any)?.response?.data?.error?.message ?? (error as Error).message)
    : null;

  return (
    <ResponsiveDialog
      open={open}
      onOpenChange={onOpenChange}
      // Half height to scan names, near-full to read a description. Strings are
      // lengths, numbers are fractions of the viewport.
      snapPoints={[0.5, 0.92]}
    >
      <ResponsiveDialogContent className="sm:max-w-lg">
        <ResponsiveDialogHeader>
          {/*
            Centred on the drawer and start-aligned in the dialog. The shell switch is
            the `md` breakpoint (see `ResponsiveDialog`), so the `md:` variant is the
            same question, without a second copy of the rule.
          */}
          <ResponsiveDialogTitle className="flex items-center justify-center gap-2 md:justify-start">
            <WrenchIcon className="size-4 shrink-0 text-muted-foreground" />
            {server.name}
          </ResponsiveDialogTitle>
          <ResponsiveDialogDescription>
            {isLoading
              ? "Asking the server what it can do"
              : message
                ? "The server did not answer"
                : `${tools.length} ${tools.length === 1 ? "tool" : "tools"}`}
          </ResponsiveDialogDescription>
        </ResponsiveDialogHeader>

        {/* A `1fr` grid track gives the ScrollArea's viewport a definite height; padding
            on the frame stays put while the list scrolls, and the symmetric `-mx-1`/`px-1` gutter keeps both sides equal. */}
        <div className="grid min-h-0 flex-1 grid-rows-[minmax(0,1fr)] px-4 pt-3 pb-4 sm:px-0 sm:pt-0 sm:pb-0">
          <ScrollArea className="-ms-1 -me-2.5 min-h-0" viewportClassName="ps-1 pe-2.5">
            {isLoading ? (
              <StackedCardsSkeleton rows={4} />
            ) : message ? (
              <div className="flex items-start gap-2 rounded-lg border border-destructive/40 bg-destructive/5 p-3">
                <AlertTriangleIcon className="mt-0.5 size-4 shrink-0 text-destructive" />
                <div className="min-w-0">
                  <p className="text-sm font-medium">Could not list tools</p>
                  <p className="text-sm/relaxed break-words text-muted-foreground">{message}</p>
                </div>
              </div>
            ) : tools.length === 0 ? (
              <p className="py-6 text-center text-sm text-muted-foreground">
                This server advertises no tools.
              </p>
            ) : (
              <ul className="space-y-2">
                {tools.map((tool) => (
                  <ToolRow key={tool.name} tool={tool} />
                ))}
              </ul>
            )}
          </ScrollArea>
        </div>
      </ResponsiveDialogContent>
    </ResponsiveDialog>
  );
}
