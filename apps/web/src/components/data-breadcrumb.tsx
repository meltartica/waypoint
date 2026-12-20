/**
 * Back control and trail for public data subpages. The back pill stands on its
 * own and the trail wraps instead of clipping a long model name behind a
 * horizontal scrollbar.
 */
import { Fragment } from "react";
import { Link } from "react-router-dom";
import { ArrowLeft, ChevronRight } from "lucide-react";

export interface DataCrumb {
  label: string;
  to?: string;
}

export function DataBreadcrumb({ trail }: { trail: DataCrumb[] }) {
  return (
    <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-2">
      <Link
        to="/data"
        className="inline-flex shrink-0 items-center gap-1.5 rounded-full border border-border/70 bg-card px-3 py-1.5 text-sm font-medium shadow-xs transition-colors hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
      >
        <ArrowLeft className="size-4" />
        Data
      </Link>
      {trail.length > 0 ? (
        <nav
          aria-label="Breadcrumb"
          className="flex min-w-0 flex-wrap items-center gap-1 text-sm text-muted-foreground"
        >
          {trail.map((item, index) => (
            <Fragment key={`${item.label}-${index}`}>
              {index > 0 ? (
                <ChevronRight className="size-3.5 shrink-0 text-muted-foreground/60" aria-hidden />
              ) : null}
              {item.to ? (
                <Link
                  to={item.to}
                  className="max-w-full break-words rounded-md px-1.5 py-0.5 font-medium text-foreground/75 transition-colors hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                >
                  {item.label}
                </Link>
              ) : (
                <span
                  aria-current="page"
                  className="max-w-full break-words px-1.5 py-0.5 font-medium text-foreground"
                >
                  {item.label}
                </span>
              )}
            </Fragment>
          ))}
        </nav>
      ) : null}
    </div>
  );
}
