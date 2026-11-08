import { Button } from "@/components/ui/button"
import type { UsageRange } from "@/hooks/useApi"

const RANGES: { value: UsageRange; label: string }[] = [
  { value: "hours", label: "Hours" },
  { value: "days", label: "Days" },
  { value: "months", label: "Months" },
  { value: "total", label: "Total" },
]

export function RangeSelector({
  value,
  onChange,
}: {
  value: UsageRange
  onChange: (range: UsageRange) => void
}) {
  return (
    /*
     * Four labels rather than an icon each, because "Total" has no honest glyph.
     * The cost is width: the four buttons plus the frame need 246px, and the
     * header only has about 237px on a phone once the menu trigger and the bell
     * are placed. The control therefore scrolls sideways in that last case
     * instead of pushing the row out or wrapping to a second line the header
     * height does not have. Reachable, and it stays a single row.
     */
    <div className="flex w-fit max-w-full gap-1 overflow-x-auto rounded-lg border p-1">
      {RANGES.map((range) => (
        <Button
          key={range.value}
          variant={value === range.value ? "default" : "ghost"}
          size="sm"
          className="shrink-0"
          onClick={() => onChange(range.value)}
        >
          {range.label}
        </Button>
      ))}
    </div>
  )
}
