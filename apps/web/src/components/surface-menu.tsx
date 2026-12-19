/**
 * Per-model surface control: one button reflecting both surfaces (API, Chat)
 * that opens a menu holding the two switches.
 */
import { Check, Minus, X } from "lucide-react"
import { Button } from "@/components/ui/button"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"
import { Switch } from "@/components/ui/switch"
import { cn } from "@/lib/utils"

export type SurfaceState = "all" | "half" | "none"

export function surfaceState(api: boolean, chat: boolean): SurfaceState {
  if (api && chat) return "all"
  if (api || chat) return "half"
  return "none"
}

const SURFACE_LABELS: Record<SurfaceState, string> = {
  all: "API and Chat enabled",
  half: "one surface enabled",
  none: "API and Chat disabled",
}

const SURFACE_ICONS = { all: Check, half: Minus, none: X } as const

export function SurfaceMenu({
  name,
  api,
  chat,
  disabled,
  onToggle,
}: {
  name: string
  api: boolean
  chat: boolean
  disabled?: boolean
  onToggle: (next: boolean, surface: "api" | "chat") => void
}) {
  const state = surfaceState(api, chat)
  const Icon = SURFACE_ICONS[state]
  const label = `Model access for ${name}: ${SURFACE_LABELS[state]}`

  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        render={
          <Button
            variant={state === "all" ? "default" : "outline"}
            size="icon-sm"
            disabled={disabled}
            aria-label={label}
            title={label}
            className={cn(
              state === "half" &&
                "border-primary/60 bg-primary/15 text-primary hover:bg-primary/25 aria-expanded:bg-primary/25",
              state === "none" && "text-muted-foreground",
            )}
          />
        }
      >
        <Icon className="size-3.5" aria-hidden />
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="min-w-44">
        <div className="px-2 py-1 text-[11px] font-medium text-muted-foreground">Model access</div>
        <DropdownMenuGroup>
          <div className="flex items-center justify-between gap-3 rounded-sm px-2 py-1.5">
            <span className="text-xs">API</span>
            <Switch
              size="sm"
              checked={api}
              onCheckedChange={(next) => onToggle(next, "api")}
              disabled={disabled}
              title="API clients: /v1, /v1beta, /api and /v1/models"
              aria-label={`API clients for ${name}`}
            />
          </div>
          <div className="flex items-center justify-between gap-3 rounded-sm px-2 py-1.5">
            <span className="text-xs">Chat</span>
            <Switch
              size="sm"
              checked={chat}
              onCheckedChange={(next) => onToggle(next, "chat")}
              disabled={disabled}
              title="The model picker in the chat sidebar"
              aria-label={`Chat for ${name}`}
            />
          </div>
        </DropdownMenuGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  )
}
