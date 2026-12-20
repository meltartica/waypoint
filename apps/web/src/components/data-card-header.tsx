/**
 * Shared card header for public data panels: consistent title and description
 * spacing without repeating decorative icons in every section.
 */
import { CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { cn } from "@/lib/utils";

export function DataCardHeader({
  title,
  description,
  className,
}: {
  title: string;
  description?: string;
  className?: string;
}) {
  return (
    <CardHeader className={cn("gap-1", className)}>
      <CardTitle className="text-base font-semibold tracking-tight sm:text-lg">
        {title}
      </CardTitle>
      {description ? (
        <CardDescription className="text-xs leading-relaxed sm:text-sm">
          {description}
        </CardDescription>
      ) : null}
    </CardHeader>
  );
}
