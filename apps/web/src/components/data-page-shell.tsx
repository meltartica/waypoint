/**
 * Public data page viewport: the public routes are outside ConsoleLayout, so
 * each data page (and its company/model subpages) owns a full-height ScrollArea
 * instead of relying on the browser's native scrollbar.
 */
import type { ReactNode } from "react";
import { ScrollArea } from "@/components/ui/scroll-area";

export function DataPageShell({ children }: { children: ReactNode }) {
  return (
    <div className="h-dvh w-full overflow-hidden bg-background text-foreground">
      <ScrollArea className="h-full w-full" viewportClassName="overscroll-contain">
        <div className="min-h-full px-4 py-6 sm:px-6 lg:px-8 lg:py-8">{children}</div>
      </ScrollArea>
    </div>
  );
}
