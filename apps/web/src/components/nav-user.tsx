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
import { Badge } from "@/components/ui/badge"
import { Skeleton } from "@/components/ui/skeleton"
import { Switch } from "@/components/ui/switch"
import {
  Drawer,
  DrawerContent,
  DrawerHeader,
  DrawerTitle,
  DrawerTrigger,
} from "@/components/ui/drawer"
import { ToolbarRadioMenu } from "@/components/toolbar-radio-menu"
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
import { cn } from "@/lib/utils"
import {
  alertsEnabled,
  alertsSupported,
  setAlertsEnabled,
} from "@/lib/desktop-alerts"
import { useDispatch } from "react-redux"
import { useNavigate } from "react-router-dom"
import { signOut } from "@/lib/api"

/**
 * The three theme choices, in the order a person thinks about them: let the system
 * decide, then override in either direction. Icons match `lucide`'s meaning rather
 * than a custom set: a monitor for "system", a sun and a moon for the overrides.
 */
const THEMES = [
  { value: "system", short: "System", Icon: MonitorIcon },
  { value: "light", short: "Light", Icon: SunIcon },
  { value: "dark", short: "Dark", Icon: MoonIcon },
] as const
const THEME_ITEMS = THEMES.map(({ value, short, Icon }) => ({
  value,
  label: short,
  icon: <Icon className="size-4" />,
}))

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
  const { isMobile, setOpenMobile } = useSidebar()
  const dispatch = useDispatch()
  const navigate = useNavigate()
  const { data: me } = useMe()
  const { theme, setTheme } = useTheme()
  const currentTheme = THEMES.find(({ value }) => value === theme) ?? THEMES[0]
  const themeMenu = (
    <ToolbarRadioMenu
      value={currentTheme.value}
      options={THEME_ITEMS}
      onChange={(next) => setTheme(next)}
      icon={<currentTheme.Icon className="size-3.5" />}
      triggerClassName="ms-auto"
    />
  )
  const [alerts, setAlerts] = useState(() => alertsEnabled())
  const [mobileOpen, setMobileOpen] = useState(false)
  const roleLabel =
    me?.roleLabel?.trim() ||
    (me?.role ? me.role.charAt(0).toUpperCase() + me.role.slice(1) : null)
  const roleBadge = roleLabel ? (
    <Badge variant="secondary" className="shrink-0 px-1.5 py-0 text-[10px] leading-4">
      {roleLabel}
    </Badge>
  ) : null
  const alertsAvailable = alertsSupported()
  const canViewKeys = hasPermission(me?.permissions ?? [], "keys.view")

  const handleAlertsChange = async (next: boolean) => {
    const result = await setAlertsEnabled(next)
    // A stored "on" with no permission is a setting that silently does
    // nothing, so the switch follows the browser's answer, not the click.
    setAlerts(result === "granted")
    if (next && result === "denied") {
      toast.error("Your browser blocked notifications. Allow them in site settings.")
    }
  }

  const closeMobile = () => {
    setMobileOpen(false)
    setOpenMobile(false)
  }

  if (loading) {
    return (
      <SidebarMenu>
        <SidebarMenuItem>
          <div
            className="flex items-center gap-2 rounded-xl border border-border bg-card p-2 shadow-xs"
            aria-busy="true"
            aria-label="Loading account"
          >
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

  if (isMobile) {
    return (
      <SidebarMenu>
        <SidebarMenuItem>
          <Drawer open={mobileOpen} onOpenChange={setMobileOpen} showSwipeHandle>
            <DrawerTrigger
              render={
                <SidebarMenuButton
                  size="lg"
                  className="h-auto rounded-xl border border-border bg-card shadow-xs aria-expanded:bg-muted"
                />
              }
            >
              <UserAvatar
                name={user.name}
                email={user.email}
                src={user.avatar || undefined}
              />
              <div className="grid flex-1 text-start text-sm leading-tight">
                <span className="flex min-w-0 items-center gap-1.5">
                  <span className="truncate font-medium">{user.name}</span>
                  {roleBadge}
                </span>
                <span className="truncate text-xs text-foreground/70">
                  {user.email}
                </span>
              </div>
              <EllipsisVerticalIcon className="ms-auto size-4" />
            </DrawerTrigger>
            <DrawerContent>
              <DrawerHeader className="pb-1">
                <DrawerTitle>Account</DrawerTitle>
              </DrawerHeader>
              <div className="min-h-0 flex-1 overflow-y-auto px-4 pt-2 pb-6">
                <div className="flex items-center gap-2.5 rounded-xl border border-border bg-card p-2.5 shadow-xs">
                  <UserAvatar
                    name={user.name}
                    email={user.email}
                    src={user.avatar || undefined}
                  />
                  <div className="grid min-w-0 flex-1 text-start text-sm leading-tight">
                    <span className="flex min-w-0 items-center gap-1.5">
                      <span className="truncate font-medium">{user.name}</span>
                      {roleBadge}
                    </span>
                    <span className="truncate text-xs text-muted-foreground">
                      {user.email}
                    </span>
                  </div>
                </div>

                <div className="mt-3 grid auto-cols-fr grid-flow-col gap-2">
                  <button
                    type="button"
                    onClick={() => {
                      closeMobile()
                      navigate("/account")
                    }}
                    className="flex min-h-16 flex-col items-center justify-center gap-1.5 rounded-xl border border-border/60 bg-muted p-2 text-xs font-medium transition-colors outline-none hover:bg-muted/70 focus-visible:ring-2 focus-visible:ring-ring/50 active:bg-accent"
                  >
                    <CircleUserRoundIcon className="size-5" />
                    Account
                  </button>
                  {canViewKeys && (
                    <button
                      type="button"
                      onClick={() => {
                        closeMobile()
                        navigate("/settings/keys")
                      }}
                      className="flex min-h-16 flex-col items-center justify-center gap-1.5 rounded-xl border border-border/60 bg-muted p-2 text-xs font-medium transition-colors outline-none hover:bg-muted/70 focus-visible:ring-2 focus-visible:ring-ring/50 active:bg-accent"
                    >
                      <KeyIcon className="size-5" />
                      API Keys
                    </button>
                  )}
                  {onOpenSettings && (
                    <button
                      type="button"
                      onClick={() => {
                        closeMobile()
                        onOpenSettings()
                      }}
                      className="flex min-h-16 flex-col items-center justify-center gap-1.5 rounded-xl border border-border/60 bg-muted p-2 text-xs font-medium transition-colors outline-none hover:bg-muted/70 focus-visible:ring-2 focus-visible:ring-ring/50 active:bg-accent"
                    >
                      <Settings2Icon className="size-5" />
                      Settings
                    </button>
                  )}
                </div>

                <div className="mt-3 divide-y divide-border/60 overflow-hidden rounded-xl border border-border/60 bg-muted">
                  <div className="flex min-h-11 items-center gap-2 px-3 py-1.5 text-xs">
                    <SunMoonIcon className="size-4 shrink-0" />
                    <span>Theme</span>
                    {themeMenu}
                  </div>
                  {alertsAvailable ? (
                    <div className="flex min-h-11 items-center gap-2 px-3 py-1.5 text-xs">
                      <BellRingIcon className="size-4 shrink-0" />
                      <span>Browser Alerts</span>
                      <Switch
                        className="ms-auto"
                        checked={alerts}
                        onCheckedChange={handleAlertsChange}
                        aria-label="Browser alerts"
                      />
                    </div>
                  ) : null}
                </div>

                <button
                  type="button"
                  onClick={() => {
                    closeMobile()
                    void signOut()
                  }}
                  className="mt-3 flex min-h-11 w-full items-center justify-center gap-2 rounded-xl border border-red-700/60 bg-red-600 px-3 text-sm font-medium text-white shadow-sm transition-colors outline-none hover:bg-red-700 focus-visible:ring-2 focus-visible:ring-red-500/50 active:bg-red-800"
                >
                  <LogOutIcon className="size-4" />
                  Log out
                </button>
              </div>
            </DrawerContent>
          </Drawer>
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
              <SidebarMenuButton
                size="lg"
                className="h-auto rounded-xl border border-border bg-card shadow-xs aria-expanded:bg-muted"
              />
            }
          >
            <UserAvatar
              name={user.name}
              email={user.email}
              src={user.avatar || undefined}
            />
            <div className="grid flex-1 text-start text-sm leading-tight">
              <span className="flex min-w-0 items-center gap-1.5">
                <span className="truncate font-medium">{user.name}</span>
                {roleBadge}
              </span>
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
                <div className="flex items-center gap-2 rounded-xl border border-border bg-card px-2 py-2 text-start text-sm shadow-xs">
                  <UserAvatar
                    name={user.name}
                    email={user.email}
                    src={user.avatar || undefined}
                  />
                  <div className="grid flex-1 text-start text-sm leading-tight">
                    <span className="flex min-w-0 items-center gap-1.5">
                      <span className="truncate font-medium">{user.name}</span>
                      {roleBadge}
                    </span>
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
                A row, not three menu items: choosing a theme is the one setting
                worth trying twice. Its box is `DropdownMenuItem`'s own, and the
                selector reuses the same toolbar dropdown button and radio menu
                as the Requests date picker, with an icon per choice.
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
                  {THEMES.map(({ value, short, Icon }) => (
                    <button
                      key={value}
                      type="button"
                      onClick={() => setTheme(value)}
                      aria-label={`${short} theme`}
                      aria-pressed={currentTheme.value === value}
                      title={`${short} theme`}
                      className={cn(
                        "flex size-6 items-center justify-center rounded-[5px] text-muted-foreground transition-colors hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/50 focus-visible:outline-none",
                        currentTheme.value === value && "bg-background text-foreground shadow-sm",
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
                    onCheckedChange={handleAlertsChange}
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
