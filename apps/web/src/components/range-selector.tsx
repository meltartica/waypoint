import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs"
import type { UsageRange } from "@/hooks/useApi"
import { cn } from "@/lib/utils"

const RANGES: { value: UsageRange; label: string }[] = [
  { value: "hours", label: "Hours" },
  { value: "days", label: "Days" },
  { value: "months", label: "Months" },
  { value: "total", label: "Total" },
]

/**
 * The usage range: one tab strip in the page-title row.
 *
 * A `Tabs` list, not a dropdown and not a toggle group. All four options are the
 * point of the control (you compare ranges), so a menu that hides three of them
 * would be the wrong shape; and the strip reads as the four mutually exclusive
 * windows over one dataset, which is exactly what it is. Only the list is
 * rendered: the panes belong to the page (the stat strip, the chart and the two
 * usage tables all read the same range from the page's state), so a
 * `TabsContent` per range would duplicate the page four times.
 *
 * Base UI's tab strip keeps its own selection, so the value is CONTROLLED and
 * the page stays the single owner of the range. A tab strip cannot be cleared
 * by clicking the active item again, which is the property the previous
 * toggle-group needed a guard for: "no range" is not a state the analytics
 * endpoint has an answer for.
 */
export function RangeSelector({
  value,
  onChange,
  fullWidth = false,
}: {
  value: UsageRange
  onChange: (range: UsageRange) => void
  fullWidth?: boolean
}) {
  return (
    <Tabs
      value={value}
      onValueChange={(next) => {
        if (next) onChange(next as UsageRange)
      }}
      className={cn("gap-0", fullWidth && "w-full min-w-0 flex-1")}
    >
      <TabsList aria-label="Usage range" className={cn(fullWidth && "flex w-full")}>
        {RANGES.map((range) => (
          <TabsTrigger key={range.value} value={range.value}>
            {range.label}
          </TabsTrigger>
        ))}
      </TabsList>
    </Tabs>
  )
}
