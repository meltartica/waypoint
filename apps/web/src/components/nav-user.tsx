import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"
import {
  SidebarMenu,
  SidebarMenuButton,
  SidebarMenuItem,
  useSidebar,
} from "@/components/ui/sidebar"
import { UserAvatar } from "@/components/user-avatar"
import { Skeleton } from "@/components/ui/skeleton"
import { Switch } from "@/components/ui/switch"
import { useMe } from "@/hooks/useApi"
import { hasPermission } from "@waypoint/types"
import {
  EllipsisVerticalIcon,
  CircleUserRoundIcon,
  BellRingIcon,
  KeyIcon,
  LogOutIcon,
  MonitorIcon,
  MoonIcon,
  Settings2Icon,
  SunIcon,
  SunMoonIcon,
} from "lucide-react"
import { useTheme } from "next-themes"
import { useState } from "react"
import { toast } from "@/lib/notify"
import {
  alertsEnabled,
  alertsSupported,
  setAlertsEnabled,
} from "@/lib/desktop-alerts"
import { cn } from "@/lib/utils"
import { useDispatch } from "react-redux"
import { useNavigate } from "react-router-dom"
import { signOut } from "@/lib/api"

/**
 * The three theme choices, in the order a person thinks about them: let the system
 * decide, then override in either direction. Icons match `lucide`'s meaning rather
 * than a custom set: a monitor for "system", a sun and a moon for the overrides.
 */
const THEMES = [
  { value: "system", label: "System theme", Icon: MonitorIcon },
  { value: "light", label: "Light mode", Icon: SunIcon },
  { value: "dark", label: "Dark mode", Icon: MoonIcon },
] as const

/**
 * The signed-in user, at the foot of the sidebar.
 *
 * The avatar is a circle holding either the account's image or initials taken
 * from the name; it renders `avatar` only when the account actually has one, so
 * the empty string passed by the shell falls through to the initials. Billing is
 * gone from this menu: there is nothing to bill, since the gateway is yours and
 * usage is metered on the Dashboard. API Keys moved here from the sidebar,
 * because the account's own credentials belong with the account; like the other
 * gated entries it is hidden rather than disabled when the permission is absent.
 */
export function NavUser({
  user,
  loading = false,
  onOpenSettings,
}: {
  user: {
    name: string
    email: string
    avatar: string
  }
  /**
   * While `/auth/me` is in flight. A skeleton row rather than "Waypoint User":
   * a placeholder name is a claim about who is signed in, and showing it for a
   * moment before the real name replaces it reads as the wrong account.
   */
  loading?: boolean
  /**
   * Chat's assistant settings (instructions, memory, knowledge, skills, tasks).
   *
   * Present only from the chat shell: the console has a real Settings page and
   * does not mount that panel. Rendered below Notifications because it is an
   * account-level surface, not a navigation entry.
   */
  onOpenSettings?: () => void
}) {
  const { isMobile } = useSidebar()
  const dispatch = useDispatch()
  const navigate = useNavigate()
  const { data: me } = useMe()
  const { theme, setTheme } = useTheme()
  const [alerts, setAlerts] = useState(() => alertsEnabled())
  const alertsAvailable = alertsSupported()
  const canViewKeys = hasPermission(me?.permissions ?? [], "keys.view")

  if (loading) {
    return (
      <SidebarMenu>
        <SidebarMenuItem>
          <div className="flex items-center gap-2 rounded-md p-2" aria-busy="true" aria-label="Loading account">
            <Skeleton className="size-8 shrink-0 rounded-full" />
            <div className="grid flex-1 gap-1.5">
              <Skeleton className="h-3 w-24 rounded-sm" />
              <Skeleton className="h-2.5 w-32 rounded-sm" />
            </div>
          </div>
        </SidebarMenuItem>
      </SidebarMenu>
    )
  }

  return (
    <SidebarMenu>
      <SidebarMenuItem>
        <DropdownMenu>
          <DropdownMenuTrigger
            render={
              <SidebarMenuButton size="lg" className="aria-expanded:bg-muted" />
            }
          >
            <UserAvatar
              name={user.name}
              email={user.email}
              src={user.avatar || undefined}
            />
            <div className="grid flex-1 text-start text-sm leading-tight">
              <span className="truncate font-medium">{user.name}</span>
              <span className="truncate text-xs text-foreground/70">
                {user.email}
              </span>
            </div>
            <EllipsisVerticalIcon className="ms-auto size-4" />
          </DropdownMenuTrigger>
          <DropdownMenuContent
            className="min-w-56"
            side={isMobile ? "bottom" : "right"}
            align="end"
            sideOffset={4}
          >
            <DropdownMenuGroup>
              <DropdownMenuLabel className="p-0 font-normal">
                <div className="flex items-center gap-2 px-1 py-1.5 text-start text-sm">
                  <UserAvatar
                    name={user.name}
                    email={user.email}
                    src={user.avatar || undefined}
                  />
                  <div className="grid flex-1 text-start text-sm leading-tight">
                    <span className="truncate font-medium">{user.name}</span>
                    <span className="truncate text-xs text-muted-foreground">
                      {user.email}
                    </span>
                  </div>
                </div>
              </DropdownMenuLabel>
            </DropdownMenuGroup>
            <DropdownMenuSeparator />
            <DropdownMenuGroup>
              <DropdownMenuItem onClick={() => navigate("/account")}>
                <CircleUserRoundIcon />
                Account
              </DropdownMenuItem>
              {canViewKeys && (
                <DropdownMenuItem onClick={() => navigate("/settings/keys")}>
                  <KeyIcon />
                  API Keys
                </DropdownMenuItem>
              )}
              {/*
                A ROW, not three menu items: a menu item closes the menu, and choosing a
                theme is the one setting you want to try twice.

                Its box is `DropdownMenuItem`'s own (`gap-1.5 rounded-md px-1.5 py-1
                text-sm`, icons at `size-4`), because a row that does not share the
                menu's metrics reads as something pasted in: the previous version was
                `text-xs` with `px-1 py-1.5`, so its label sat 1px off every other row
                and 2px smaller. The segmented control takes the right end with
                `ms-auto`, and only the buttons inside it are interactive - the row
                itself is not a target, which is why it has no hover state.
              */}
              <div className="flex items-center gap-1.5 rounded-md px-1.5 py-1 text-sm">
                {/* No colour class: the other rows' icons inherit the item's
                    foreground, and a muted one here made this row read as disabled. */}
                <SunMoonIcon className="size-4 shrink-0" />
                <span>Theme</span>
                <div
                  role="group"
                  aria-label="Theme"
                  className="ms-auto flex items-center gap-0.5 rounded-md bg-muted p-0.5"
                >
                  {THEMES.map(({ value, label, Icon }) => (
                    <button
                      key={value}
                      type="button"
                      onClick={() => setTheme(value)}
                      aria-label={label}
                      aria-pressed={theme === value}
                      title={label}
                      className={cn(
                        "flex size-6 items-center justify-center rounded-[5px] text-muted-foreground transition-colors hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/50 focus-visible:outline-none",
                        theme === value && "bg-background text-foreground shadow-sm",
                      )}
                    >
                      <Icon className="size-3.5" />
                    </button>
                  ))}
                </div>
              </div>

              {/*
                Browser alerts: the permission is requested HERE, from a click, and only when
                turning it on. A prompt on page load trains people to block it, and a blocked
                prompt cannot be re-asked by the app - only by the browser's site settings.
              */}
              {alertsAvailable ? (
                <div className="flex items-center gap-1.5 rounded-md px-1.5 py-1 text-sm">
                  <BellRingIcon className="size-4 shrink-0" />
                  <span>Browser Alerts</span>
                  <Switch
                    className="ms-auto"
                    checked={alerts}
                    onCheckedChange={async (next) => {
                      const result = await setAlertsEnabled(next)
                      // A stored "on" with no permission is a setting that silently does
                      // nothing, so the switch follows the browser's answer, not the click.
                      setAlerts(result === "granted")
                      if (next && result === "denied") {
                        toast.error("Your browser blocked notifications. Allow them in site settings.")
                      }
                    }}
                    aria-label="Browser alerts"
                  />
                </div>
              ) : null}
              {onOpenSettings && (
                <DropdownMenuItem onClick={onOpenSettings}>
                  <Settings2Icon />
                  Settings
                </DropdownMenuItem>
              )}
            </DropdownMenuGroup>
            <DropdownMenuSeparator />
            {/*
              Signing out ends the sign-in on BOTH shells: the refresh cookie is shared, so
              clearing this origin's state alone would leave the other one signed in and sign
              this one back in on the next load. `signOut` calls the server first.
            */}
            <DropdownMenuItem onClick={() => void signOut()}>
              <LogOutIcon />
              Log out
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      </SidebarMenuItem>
    </SidebarMenu>
  )
}
