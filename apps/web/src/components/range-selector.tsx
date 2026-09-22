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
    <div className="flex w-fit gap-1 rounded-lg border p-1">
      {RANGES.map((range) => (
        <Button
          key={range.value}
          variant={value === range.value ? "default" : "ghost"}
          size="sm"
          onClick={() => onChange(range.value)}
        >
          {range.label}
        </Button>
      ))}
    </div>
  )
}
