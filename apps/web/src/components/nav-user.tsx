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
import { useMe } from "@/hooks/useApi"
import { hasPermission } from "@waypoint/types"
import {
  EllipsisVerticalIcon,
  CircleUserRoundIcon,
  BellIcon,
  KeyIcon,
  LogOutIcon,
} from "lucide-react"
import { useDispatch } from "react-redux"
import { useNavigate } from "react-router-dom"
import { clearAuth } from "@/store/slices/authSlice"
import { setNotificationPanelOpen } from "@/lib/notify"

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
}: {
  user: {
    name: string
    email: string
    avatar: string
  }
}) {
  const { isMobile } = useSidebar()
  const dispatch = useDispatch()
  const navigate = useNavigate()
  const { data: me } = useMe()
  const canViewKeys = hasPermission(me?.permissions ?? [], "keys.view")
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
              <DropdownMenuItem onClick={() => navigate("/console/account")}>
                <CircleUserRoundIcon />
                Account
              </DropdownMenuItem>
              {canViewKeys && (
                <DropdownMenuItem onClick={() => navigate("/console/settings/keys")}>
                  <KeyIcon />
                  API Keys
                </DropdownMenuItem>
              )}
              <DropdownMenuItem onClick={() => setNotificationPanelOpen(true)}>
                <BellIcon />
                Notifications
              </DropdownMenuItem>
            </DropdownMenuGroup>
            <DropdownMenuSeparator />
            <DropdownMenuItem onClick={() => dispatch(clearAuth())}>
              <LogOutIcon />
              Log out
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      </SidebarMenuItem>
    </SidebarMenu>
  )
}
