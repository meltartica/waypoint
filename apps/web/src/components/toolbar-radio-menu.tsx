import type { ReactNode } from "react"
import { CalendarDays } from "lucide-react"
import { Button } from "@/components/ui/button"
import { cn } from "@/lib/utils"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"

export interface MenuOption<T extends string> {
  value: T
  label: string
  icon?: ReactNode
}

/** Shared outline icon+label dropdown used by toolbar dates and the theme selector. */
export function ToolbarRadioMenu<T extends string>({
  value,
  options,
  onChange,
  icon,
  triggerClassName,
  contentClassName = "w-44",
}: {
  value: T
  options: readonly MenuOption<T>[]
  onChange: (value: T) => void
  icon: ReactNode
  triggerClassName?: string
  contentClassName?: string
}) {
  const label = options.find((option) => option.value === value)?.label ?? options[0]?.label ?? ""
  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        render={
          <Button
            variant="outline"
            className={cn("gap-1.5 px-2.5 text-xs sm:text-sm", triggerClassName)}
          />
        }
      >
        {icon}
        <span className="truncate">{label}</span>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className={contentClassName}>
        <DropdownMenuRadioGroup
          value={value}
          onValueChange={(next) => {
            if (next) onChange(next as T)
          }}
        >
          {options.map((option) => (
            <DropdownMenuRadioItem key={option.value} value={option.value}>
              {option.icon}
              {option.label}
            </DropdownMenuRadioItem>
          ))}
        </DropdownMenuRadioGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

/** The standard toolbar date-range selector used beside the search field. */
export function DateRangeMenu<T extends string>({
  value,
  options,
  onChange,
}: {
  value: T
  options: readonly MenuOption<T>[]
  onChange: (value: T) => void
}) {
  return (
    <ToolbarRadioMenu
      value={value}
      options={options}
      onChange={onChange}
      icon={<CalendarDays className="size-3.5" />}
    />
  )
}
