/**
 * The one page toolbar for search plus filters.
 *
 * Mirrors the audit toolbar: the search field takes every spare pixel with an icon
 * inside, and on a phone it collapses to the placeholder "Search" then expands to
 * full width on focus or text. Other controls sit in one wrapping group and hide
 * while the phone search is open so typing never competes with them.
 */
import { useState } from "react"
import { Search, X } from "lucide-react"
import { Input } from "@/components/ui/input"
import { useIsMobile } from "@/hooks/use-mobile"
import { cn } from "@/lib/utils"

export function SearchToolbar({
  value,
  onChange,
  placeholder,
  ariaLabel,
  children,
  className,
  inputClassName,
}: {
  value: string
  onChange: (value: string) => void
  placeholder: string
  ariaLabel: string
  children?: React.ReactNode
  className?: string
  inputClassName?: string
}) {
  const isMobile = useIsMobile()
  const [focused, setFocused] = useState(false)
  const expanded = focused || value.length > 0

  return (
    <div className={cn("flex min-w-0 flex-wrap items-center gap-1.5", className)}>
      <div className="relative min-w-[5.25rem] flex-1 transition-all duration-200">
        <Search className="pointer-events-none absolute start-2.5 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground" />
        <Input
          value={value}
          onChange={(event) => onChange(event.target.value)}
          onFocus={() => setFocused(true)}
          onBlur={() => setFocused(false)}
          placeholder={isMobile ? "Search" : placeholder}
          aria-label={ariaLabel}
          className={cn("h-8 w-full ps-8", value ? "pe-7" : "pe-3", inputClassName)}
        />
        {value ? (
          <button
            type="button"
            className="absolute end-1.5 top-1/2 flex size-5 -translate-y-1/2 items-center justify-center rounded-sm text-muted-foreground hover:text-foreground"
            aria-label="Clear search"
            onClick={() => {
              onChange("")
              setFocused(false)
            }}
          >
            <X className="size-3.5" />
          </button>
        ) : null}
      </div>

      {children ? (
        <div
          className={cn(
            "flex min-w-0 max-w-full shrink-0 flex-wrap items-center gap-1.5",
            expanded && "max-sm:hidden",
          )}
        >
          {children}
        </div>
      ) : null}
    </div>
  )
}
