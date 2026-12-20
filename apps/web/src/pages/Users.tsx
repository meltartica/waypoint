import { useMemo, useRef, useState, type PointerEvent as ReactPointerEvent } from "react"
import {
  useCreateRole,
  useDeleteRole,
  useDeleteUser,
  useMe,
  useRoles,
  useUpdateRole,
  useUpdateUserQuota,
  useUsers,
  type RoleRow,
  type UserRow,
} from "@/hooks/useApi"
import { hasPermission, WILDCARD } from "@waypoint/types"
import { WorkspacesSection } from "@/components/workspaces-card"
import { Section, SectionHeader } from "@/components/section"
import { PageHeaderActions } from "@/components/page-header-actions"
import { CreateUserDialog } from "@/components/create-user-dialog"
import { EditUserDialog } from "@/components/edit-user-dialog"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "@/components/ui/dialog"
import {
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from "@/components/ui/empty"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"
import { ScrollArea } from "@/components/ui/scroll-area"
import { Textarea } from "@/components/ui/textarea"
import {
  ResponsiveDialog,
  ResponsiveDialogContent,
  ResponsiveDialogFooter,
  ResponsiveDialogHeader,
  ResponsiveDialogTitle,
} from "@/components/ui/responsive-dialog"
import { MemberRowsSkeleton, RoleRowsSkeleton } from "@/components/page-skeletons"
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs"
import { Toggle } from "@/components/ui/toggle"
import { AlertTriangle, Check, Gauge, Lock, Plus, Shield, Trash2, Users as UsersIcon, Wallet } from "lucide-react"
import { toast } from "@/lib/notify"

interface Permission {
  key: string
  label: string
  description: string
  group: string
}

interface RoleTemplate {
  id: string
  label: string
  description: string
  permissions: string[]
}

/*
 * Group labels for the permission clusters.
 *
 * A map rather than string munging, because "mcp" capitalised is "Mcp" and the
 * `access` group is about people and keys rather than "Access". The fallback keeps
 * a group added to the catalog later visible instead of dropping it, so a new group
 * can never be hidden by a list written here.
 */
const GROUP_LABELS: Record<string, string> = {
  accounts: "Accounts",
  models: "Models",
  usage: "Usage",
  mcp: "MCP",
  access: "Users & keys",
}

function groupLabel(group: string): string {
  return GROUP_LABELS[group] ?? group.charAt(0).toUpperCase() + group.slice(1)
}

/**
 * Permission toggles, clustered by the catalog's own group.
 *
 * Clusters rather than one flat wall of seventeen badges: a reader can see at a
 * glance which part of the product a role reaches ("Usage: 3 of 6") instead of
 * counting badges. Each toggle states what activating it allows in its title,
 * because a bare key like `usage.viewAll` is not self-explanatory, and the count
 * per cluster is the summary the role list shows in one number.
 */
function PermissionBadges({
  permissions,
  catalog,
  onToggle,
  disabled,
  wildcard,
}: {
  permissions: string[]
  catalog: Permission[]
  onToggle?: (key: string, next: boolean) => void
  disabled?: boolean
  /** Role holds `*`: every badge reads as active and toggling is off. */
  wildcard?: boolean
}) {
  const groups = useMemo(() => {
    const byGroup = new Map<string, Permission[]>()
    for (const permission of catalog) {
      const list = byGroup.get(permission.group)
      if (list) list.push(permission)
      else byGroup.set(permission.group, [permission])
    }
    return [...byGroup.entries()]
  }, [catalog])

  return (
    <div className="space-y-4">
      {groups.map(([group, items]) => {
        const activeCount = items.filter(
          (p) => wildcard || permissions.includes(p.key) || permissions.includes(WILDCARD),
        ).length
        return (
          <div key={group} className="space-y-2">
            <div className="flex items-center justify-between gap-3">
              <span className="text-xs font-medium text-muted-foreground">{groupLabel(group)}</span>
              <span className="text-xs tabular-nums text-muted-foreground">
                {activeCount} of {items.length}
              </span>
            </div>
            <div className="flex flex-wrap gap-1.5">
              {items.map((p) => {
                const active = wildcard || permissions.includes(p.key) || permissions.includes(WILDCARD)
                return (
                  <Toggle
                    key={p.key}
                    size="sm"
                    variant="outline"
                    pressed={active}
                    disabled={disabled || !onToggle}
                    onPressedChange={(next: boolean) => onToggle?.(p.key, next)}
                    title={p.description}
                    aria-label={`${p.label}: ${p.description}`}
                    className="gap-1.5 data-[pressed]:border-primary data-[pressed]:bg-primary/10 data-[pressed]:text-foreground"
                  >
                    {active ? <Check className="size-3" /> : <Lock className="size-3" />}
                    {p.label}
                  </Toggle>
                )
              })}
            </div>
          </div>
        )
      })}
    </div>
  )
}

/**
 * Create, edit or inspect a role.
 *
 * `canManage` is false for a caller without `roles.manage`: they still reach this
 * dialog (the row's action reads "View"), because a permission set that cannot be
 * read is a role nobody can reason about, and the fields are disabled so inspecting
 * never looks like editing.
 */
function RoleDialog({
  catalog,
  templates,
  role,
  open,
  onOpenChange,
  canManage = true,
}: {
  catalog: Permission[]
  templates: RoleTemplate[]
  /** Absent when creating. */
  role?: RoleRow
  open: boolean
  onOpenChange: (open: boolean) => void
  canManage?: boolean
}) {
  const editing = Boolean(role)
  const readOnly = !canManage
  const [name, setName] = useState(role?.name ?? "")
  const [label, setLabel] = useState(role?.label ?? "")
  const [description, setDescription] = useState(role?.description ?? "")
  const [permissions, setPermissions] = useState<string[]>(role?.permissions ?? [])
  const [templateId, setTemplateId] = useState<string>("")
  const [tab, setTab] = useState<"general" | "permissions">("general")

  const createRole = useCreateRole()
  const updateRole = useUpdateRole()
  const busy = createRole.isPending || updateRole.isPending

  // A fresh dialog starts from the selected template rather than an empty set,
  // so "Operator plus one thing" is one click instead of sixteen.
  const applyTemplate = (id: string) => {
    setTemplateId(id)
    const tpl = templates.find((t) => t.id === id)
    if (!tpl) return
    setPermissions(tpl.permissions)
    if (!editing) {
      setLabel(tpl.label)
      setDescription(tpl.description)
      setName(`${tpl.id}-copy`)
    }
  }

  const toggle = (key: string, next: boolean) =>
    setPermissions((prev) => (next ? [...new Set([...prev, key])] : prev.filter((k) => k !== key)))

  const submit = async () => {
    try {
      if (editing && role) {
        await updateRole.mutateAsync({
          id: role.id,
          label,
          description: description || null,
          permissions,
        })
        toast.success(`Updated ${label}`)
      } else {
        await createRole.mutateAsync({ name, label, description: description || null, permissions })
        toast.success(`Created ${label}`)
      }
      onOpenChange(false)
    } catch (err: any) {
      toast.error(err.response?.data?.error?.message ?? err.message)
    }
  }

  const isWildcard = permissions.includes(WILDCARD)

  return (
    <ResponsiveDialog open={open} onOpenChange={onOpenChange} snapPoints={[0.92]}>
      <ResponsiveDialogContent className="sm:max-w-xl">
        <ResponsiveDialogHeader>
          <ResponsiveDialogTitle>
            {editing ? `${readOnly ? "View" : "Edit"} ${role?.label}` : "New role"}
          </ResponsiveDialogTitle>
        </ResponsiveDialogHeader>

        <div className="grid min-h-0 min-w-0 flex-1 grid-rows-[minmax(0,1fr)] px-4 pt-2 pb-4 sm:px-0 sm:pt-0 sm:pb-0">
          <Tabs
            value={tab}
            onValueChange={(value) => setTab(value as "general" | "permissions")}
            className="flex min-h-0 min-w-0 flex-col gap-3"
          >
            <TabsList className="grid w-full shrink-0 grid-cols-2">
              <TabsTrigger value="general">General</TabsTrigger>
              <TabsTrigger value="permissions" className="gap-1.5">
                Permissions
                <span className="text-[11px] tabular-nums text-muted-foreground">
                  {wildcardOrCount(permissions, catalog.length)}
                </span>
              </TabsTrigger>
            </TabsList>

            <ScrollArea className="-ms-1 -me-2.5 min-h-0 min-w-0 flex-1" viewportClassName="ps-1 pe-2.5">
              <TabsContent value="general" className="min-w-0 space-y-4 pb-1">
                {!editing && !readOnly ? (
                  <div className="space-y-2">
                    <Label>Template</Label>
                    <div className="flex flex-wrap gap-2">
                      {templates.map((t) => (
                        <Button
                          key={t.id}
                          type="button"
                          size="sm"
                          variant={templateId === t.id ? "secondary" : "outline"}
                          onClick={() => applyTemplate(t.id)}
                          title={t.description}
                        >
                          <Shield className="size-3.5" />
                          {t.label}
                        </Button>
                      ))}
                    </div>
                  </div>
                ) : null}

                <div className="grid gap-3 sm:grid-cols-2">
                  {!editing ? (
                    <div className="grid gap-1.5">
                      <Label htmlFor="role-name">Identifier</Label>
                      <Input
                        id="role-name"
                        value={name}
                        onChange={(e) => setName(e.target.value)}
                        placeholder="ml-engineer"
                        disabled={readOnly}
                        className="font-mono text-sm"
                      />
                    </div>
                  ) : null}
                  <div className="grid gap-1.5">
                    <Label htmlFor="role-label">Display name</Label>
                    <Input
                      id="role-label"
                      value={label}
                      onChange={(e) => setLabel(e.target.value)}
                      placeholder="ML Engineer"
                      disabled={readOnly}
                    />
                  </div>
                </div>

                <div className="grid gap-1.5">
                  <Label htmlFor="role-desc">Description</Label>
                  <Textarea
                    id="role-desc"
                    value={description}
                    onChange={(e) => setDescription(e.target.value)}
                    placeholder="What this role is for"
                    disabled={readOnly}
                    rows={3}
                  />
                </div>
              </TabsContent>

              <TabsContent value="permissions" className="min-w-0 space-y-3 pb-1">
                <div className="flex items-center justify-between gap-2">
                  <Label>Permissions</Label>
                  <span className="text-xs tabular-nums text-muted-foreground">
                    {wildcardOrCount(permissions, catalog.length)} active
                  </span>
                </div>
                <PermissionBadges
                  permissions={permissions}
                  catalog={catalog}
                  onToggle={isWildcard || readOnly ? undefined : toggle}
                  disabled={readOnly}
                  wildcard={isWildcard}
                />
              </TabsContent>
            </ScrollArea>
          </Tabs>
        </div>

        <ResponsiveDialogFooter>
          <Button type="button" variant="outline" onClick={() => onOpenChange(false)}>
            {readOnly ? "Close" : "Cancel"}
          </Button>
          {readOnly ? null : (
            <Button
              type="button"
              onClick={submit}
              disabled={busy || !label.trim() || (!editing && !name.trim())}
            >
              {busy ? "Saving..." : editing ? "Save changes" : "Create role"}
            </Button>
          )}
        </ResponsiveDialogFooter>
      </ResponsiveDialogContent>
    </ResponsiveDialog>
  )
}

function wildcardOrCount(permissions: string[], total: number): number {
  return permissions.includes(WILDCARD) ? total : permissions.length
}

/** The one-line permission summary a role row shows in place of the badge wall. */
function permissionSummary(role: RoleRow, total: number): string {
  if (role.isWildcard) return "All permissions"
  return `${role.permissions.length} of ${total} permissions`
}

/**
 * Set another person's spend cap and request limit.
 *
 * Both are sent together because the route reads an OMITTED field as "leave it
 * alone" and `null` as "clear it" — so an operator editing only the request limit
 * cannot accidentally wipe the cap.
 */
function QuotaDialog({ user, disabled }: { user: UserRow; disabled: boolean }) {
  const [open, setOpen] = useState(false)
  const [limit, setLimit] = useState(user.quota.budget ? String(user.quota.budget.limitUsd) : "")
  const [period, setPeriod] = useState<"day" | "month" | "total">(user.quota.budget?.period ?? "month")
  const [action, setAction] = useState<"warn" | "block">(user.quota.budget?.action ?? "block")
  const [requests, setRequests] = useState(user.quota.rateLimits ? String(user.quota.rateLimits.requests) : "")
  const [window, setWindow] = useState(user.quota.rateLimits?.window ?? "1m")
  const update = useUpdateUserQuota()

  const save = async () => {
    const limitValue = Number(limit)
    const requestValue = Number(requests)
    const quota: { budget: unknown; rateLimits: unknown } = { budget: null, rateLimits: null }

    if (limit !== "") {
      if (!Number.isFinite(limitValue) || limitValue <= 0) {
        toast.error("Enter a spend limit greater than 0, or leave it empty for no limit.")
        return
      }
      quota.budget = { limitUsd: limitValue, period, action }
    }
    if (requests !== "") {
      if (!Number.isInteger(requestValue) || requestValue < 1) {
        toast.error("Enter a whole number of requests, or leave it empty for no limit.")
        return
      }
      quota.rateLimits = { requests: requestValue, window }
    }

    try {
      await update.mutateAsync({ id: user.id, quota })
      toast.success(`Limits updated for ${user.email}`)
      setOpen(false)
    } catch (err: any) {
      toast.error(err.response?.data?.error?.message ?? err.message)
    }
  }

  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogTrigger
        render={
          <Button
            variant="ghost"
            size="icon-sm"
            title={`Edit limits for ${user.email}`}
            aria-label={`Edit limits for ${user.email}`}
            disabled={disabled}
          />
        }
      >
        <Gauge />
      </DialogTrigger>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>Limits for {user.email}</DialogTitle>
          <DialogDescription>
            These apply to every key this person holds. Leave a field empty for no limit.
          </DialogDescription>
        </DialogHeader>

        <Tabs defaultValue="spend" className="gap-4">
          <TabsList className="grid w-full grid-cols-2">
            <TabsTrigger value="spend">
              <Wallet />
              Spend
            </TabsTrigger>
            <TabsTrigger value="requests">
              <Gauge />
              Requests
            </TabsTrigger>
          </TabsList>
          <TabsContent value="spend" className="space-y-3">
            <div className="space-y-2">
              <Label htmlFor="user-quota-limit">Spend (USD)</Label>
              <Input
                id="user-quota-limit"
                inputMode="decimal"
                placeholder="20.00"
                value={limit}
                onChange={(e) => setLimit(e.target.value)}
              />
            </div>
            <div className="grid gap-3 sm:grid-cols-2">
              <div className="space-y-2">
                <Label htmlFor="user-quota-period">Period</Label>
              <Select
                id="user-quota-period"
                items={[
                  { value: "day", label: "Day" },
                  { value: "month", label: "Month" },
                  { value: "total", label: "Total" },
                ]}
                value={period}
                onValueChange={(value) => setPeriod(value as typeof period)}
              >
                <SelectTrigger className="w-full">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="day">Day</SelectItem>
                  <SelectItem value="month">Month</SelectItem>
                  <SelectItem value="total">Total</SelectItem>
                </SelectContent>
              </Select>
            </div>
            <div className="space-y-2">
              <Label htmlFor="user-quota-action">Exceeded</Label>
              <Select
                id="user-quota-action"
                items={[
                  { value: "block", label: "Refuse" },
                  { value: "warn", label: "Report" },
                ]}
                value={action}
                onValueChange={(value) => setAction(value as typeof action)}
              >
                <SelectTrigger className="w-full">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="block">Refuse</SelectItem>
                  <SelectItem value="warn">Report</SelectItem>
                </SelectContent>
              </Select>
            </div>
            </div>
          </TabsContent>

          <TabsContent value="requests" className="space-y-3">
            <div className="grid gap-3 sm:grid-cols-2">
              <div className="space-y-2">
                <Label htmlFor="user-quota-requests">Requests</Label>
              <Input
                id="user-quota-requests"
                type="number"
                min={1}
                placeholder="none"
                value={requests}
                onChange={(e) => setRequests(e.target.value)}
              />
            </div>
            <div className="space-y-2">
              <Label htmlFor="user-quota-window">Per</Label>
              <Select
                id="user-quota-window"
                items={[
                  { value: "1s", label: "1 second" },
                  { value: "1m", label: "1 minute" },
                  { value: "1h", label: "1 hour" },
                  { value: "1d", label: "1 day" },
                ]}
                value={window}
                onValueChange={(value) => value != null && setWindow(value)}
              >
                <SelectTrigger className="w-full">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="1s">1 second</SelectItem>
                  <SelectItem value="1m">1 minute</SelectItem>
                  <SelectItem value="1h">1 hour</SelectItem>
                  <SelectItem value="1d">1 day</SelectItem>
                </SelectContent>
              </Select>
            </div>
            </div>
          </TabsContent>
        </Tabs>

        <DialogFooter>
          <DialogClose render={<Button variant="outline" />}>Cancel</DialogClose>
          <Button onClick={save} disabled={update.isPending}>
            {update.isPending ? "Saving..." : "Save limits"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

/**
 * The user list, as column definitions for the shared data table.
 *
 * Declared in a hook because the role cell needs the assign mutation, the role
 * list and the current user — all of which only exist inside the component.
 */
/**
 * One member, as a row.
 *
 * The members list was a nine-column table behind a 760px floor: on a phone it showed the
 * name and scrolled everything else off the side, and the two things an operator actually
 * changes - the role and the quota - were the ones out of reach. A row carries all four
 * facts at any width: who, which role, what they have spent, and the two controls.
 */
function MemberRow({
  user,
  me,
  roleItems,
  canManageUsers,
  deleteUser,
}: {
  user: UserRow
  me: { id: string } | undefined
  roleItems: Record<string, string>
  canManageUsers: boolean
  deleteUser: ReturnType<typeof useDeleteUser>
}) {
  const isMe = user.id === me?.id

  return (
    <div className="flex items-center gap-2 px-3 py-1.5 sm:gap-3">
      <img
        src={user.avatar}
        alt=""
        className="size-8 shrink-0 rounded-full object-cover"
      />
      <div className="min-w-0 flex-1">
        <p className="flex items-center gap-1.5 text-sm font-medium leading-tight">
          <span className="truncate">{user.name || user.username || user.email}</span>
          {isMe ? (
            <Badge variant="secondary" className="shrink-0 text-[10px] font-normal">
              You
            </Badge>
          ) : null}
        </p>
        {user.name || user.username ? (
          <p className="truncate text-[11px] leading-tight text-muted-foreground">
            {user.username ? `@${user.username} · ${user.email}` : user.email}
          </p>
        ) : null}
      </div>

      <Badge variant="outline" className="shrink-0 text-[10px] font-normal">
        {roleItems[user.role?.id ?? ""] ?? "No role"}
      </Badge>

      <div className="flex shrink-0 items-center gap-0.5">
        <EditUserDialog user={user} disabled={!canManageUsers} roleItems={roleItems} />
        <QuotaDialog user={user} disabled={!canManageUsers} />
        <Button
          variant="ghost"
          size="icon-sm"
          title={`Delete ${user.email}`}
          aria-label={`Delete ${user.email}`}
          disabled={!canManageUsers || isMe}
          onClick={() => {
            if (!confirm(`Delete ${user.email}? Their requests and keys go too.`)) return
            deleteUser.mutate(user.id, {
              onSuccess: () => toast.success("User deleted"),
              onError: (err: any) => toast.error(err.response?.data?.error?.message ?? err.message),
            })
          }}
        >
          <Trash2 className="size-3.5" />
        </Button>
      </div>
    </div>
  )
}


const TAB_VALUES = ["members", "roles", "workspaces"] as const

export default function Users() {
  const { data: me } = useMe()
  const { data: users, isLoading: usersLoading, isError: usersError } = useUsers()
  const { data: roleData, isLoading: rolesLoading, isError: rolesError } = useRoles()
  const deleteUser = useDeleteUser()
  const deleteRole = useDeleteRole()

  const [editingRole, setEditingRole] = useState<RoleRow | null>(null)
  const [creating, setCreating] = useState(false)
  const [creatingUser, setCreatingUser] = useState(false)
  const [editingWorkspace, setEditingWorkspace] = useState(false)
  const [activeTab, setActiveTab] = useState("members")
  const dragRef = useRef<{ pointerId: number; startX: number; moved: boolean } | null>(null)
  const suppressClickRef = useRef(false)

  const selectTab = (value: string) => {
    setActiveTab(value)
    if (value !== "workspaces") setEditingWorkspace(false)
  }

  const catalog = roleData?.catalog.permissions ?? []
  const templates = roleData?.catalog.templates ?? []
  const roles = roleData?.roles ?? []
  const memberCount = users?.length ?? 0

  /**
   * value → label, handed to `Select.Root`.
   *
   * Base UI's `SelectValue` resolves the selected label from this map; without
   * it the trigger falls back to rendering the raw value, which showed the
   * role's cuid (`role_sys_admin`) instead of "Admin".
   */
  const roleItems = useMemo(
    () => Object.fromEntries(roles.map((r) => [r.id, r.label])),
    [roles],
  )

  const myPermissions = me?.permissions ?? []
  const canManageUsers = hasPermission(myPermissions, "users.manage")
  const canManageRoles = hasPermission(myPermissions, "roles.manage")
  const canManageWorkspaces = hasPermission(myPermissions, "settings.manage")

  /*
   * A person can be created here now: `POST /auth/register` is first-run only, so before
   * this the operator had no way to add a second account at all.
   */
  const newUserButton = canManageUsers ? (
    <Button size="sm" onClick={() => setCreatingUser(true)}>
      <Plus className="size-3.5" />
      Add user
    </Button>
  ) : null

  const newRoleButton = canManageRoles ? (
    <Button size="sm" onClick={() => setCreating(true)}>
      <Plus className="size-3.5" />
      New role
    </Button>
  ) : null

  const newWorkspaceButton = canManageWorkspaces ? (
    <Button size="sm" onClick={() => setEditingWorkspace(true)}>
      <Plus className="size-3.5" />
      New workspace
    </Button>
  ) : null

  const headerAction =
    activeTab === "members" ? newUserButton : activeTab === "roles" ? newRoleButton : newWorkspaceButton

  const tabAtX = (list: HTMLElement, x: number): string | null => {
    const tabs = Array.from(list.querySelectorAll<HTMLElement>('[role="tab"]'))
    let value: string | null = null
    let best = Infinity
    tabs.forEach((tab, index) => {
      const rect = tab.getBoundingClientRect()
      const distance = Math.abs(x - (rect.left + rect.right) / 2)
      if (distance < best) {
        best = distance
        value = TAB_VALUES[index] ?? null
      }
    })
    return value
  }

  const onTabsPointerDown = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (e.pointerType === "mouse" && e.button !== 0) return
    dragRef.current = { pointerId: e.pointerId, startX: e.clientX, moved: false }
    suppressClickRef.current = false
  }

  const onTabsPointerMove = (e: ReactPointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current
    if (!drag || drag.pointerId !== e.pointerId) return
    if (!drag.moved) {
      if (Math.abs(e.clientX - drag.startX) < 6) return
      drag.moved = true
      suppressClickRef.current = true
      e.currentTarget.setPointerCapture(e.pointerId)
    }
    const value = tabAtX(e.currentTarget, e.clientX)
    if (value && value !== activeTab) selectTab(value)
  }

  const endTabsDrag = (e: ReactPointerEvent<HTMLDivElement>, cancelled: boolean) => {
    const drag = dragRef.current
    if (!drag || drag.pointerId !== e.pointerId) return
    dragRef.current = null
    if (e.currentTarget.hasPointerCapture(e.pointerId)) {
      e.currentTarget.releasePointerCapture(e.pointerId)
    }
    if (drag.moved) {
      if (!cancelled) {
        const value = tabAtX(e.currentTarget, e.clientX)
        if (value) selectTab(value)
      }
      setTimeout(() => {
        suppressClickRef.current = false
      }, 0)
    } else {
      suppressClickRef.current = false
    }
  }

  const tabContent =
    "space-y-4 animate-in fade-in-0 slide-in-from-bottom-1 duration-200 motion-reduce:animate-none"

  return (
    <div className="w-full">
      <PageHeaderActions>{headerAction}</PageHeaderActions>
      <Tabs value={activeTab} onValueChange={selectTab} className="gap-5">
        <TabsList
          className="h-auto w-full touch-pan-y select-none flex-wrap justify-start gap-1 p-1 group-data-horizontal/tabs:h-auto sm:w-fit"
          onPointerDown={onTabsPointerDown}
          onPointerMove={onTabsPointerMove}
          onPointerUp={(e) => endTabsDrag(e, false)}
          onPointerCancel={(e) => endTabsDrag(e, true)}
          onClickCapture={(e) => {
            if (!suppressClickRef.current) return
            suppressClickRef.current = false
            e.preventDefault()
            e.stopPropagation()
          }}
        >
          <TabsTrigger value="members" className="h-7 flex-1 px-3 sm:flex-none">
            Members
          </TabsTrigger>
          <TabsTrigger value="roles" className="h-7 flex-1 px-3 sm:flex-none">
            Roles
          </TabsTrigger>
          <TabsTrigger value="workspaces" className="h-7 flex-1 px-3 sm:flex-none">
            Workspaces
          </TabsTrigger>
        </TabsList>

        <TabsContent value="members" className={tabContent}>
          <Section>
            <SectionHeader title="Members" />
            {usersError ? (
              <Empty className="w-full border py-12">
                <EmptyHeader>
                  <EmptyMedia variant="icon">
                    <AlertTriangle />
                  </EmptyMedia>
                  <EmptyTitle>Could not load members</EmptyTitle>
                  <EmptyDescription>This page needs permission to manage users.</EmptyDescription>
                </EmptyHeader>
              </Empty>
            ) : usersLoading ? (
              <MemberRowsSkeleton />
            ) : memberCount === 0 ? (
              <Empty className="w-full border py-12">
                <EmptyHeader>
                  <EmptyMedia variant="icon">
                    <UsersIcon />
                  </EmptyMedia>
                  <EmptyTitle>No members yet</EmptyTitle>
                  <EmptyDescription>
                    The first account to register is connected to the Admin role. Everyone else appears
                    here after they sign in.
                  </EmptyDescription>
                </EmptyHeader>
              </Empty>
            ) : (
              <div className="divide-y divide-border overflow-hidden rounded-xl border bg-card">
                {(users ?? []).map((u) => (
                  <MemberRow
                    key={u.id}
                    user={u}
                    me={me}
                    roleItems={roleItems}
                    canManageUsers={canManageUsers}
                    deleteUser={deleteUser}
                  />
                ))}
              </div>
            )}
          </Section>

          {/* Mounted only while open, so the drawer's state starts clean on every visit. */}
          {creatingUser ? (
            <CreateUserDialog
              open
              onOpenChange={(next) => {
                if (!next) setCreatingUser(false)
              }}
              roles={roles}
            />
          ) : null}
        </TabsContent>

        <TabsContent value="roles" className={tabContent}>
          <Section>
            <SectionHeader title="Roles" />
            {rolesError ? (
              <Empty className="w-full border py-12">
                <EmptyHeader>
                  <EmptyMedia variant="icon">
                    <AlertTriangle />
                  </EmptyMedia>
                  <EmptyTitle>Could not load roles</EmptyTitle>
                  <EmptyDescription>This page needs permission to manage users.</EmptyDescription>
                </EmptyHeader>
              </Empty>
            ) : rolesLoading ? (
              <RoleRowsSkeleton />
            ) : roles.length === 0 ? (
              <Empty className="w-full border py-12">
                <EmptyHeader>
                  <EmptyMedia variant="icon">
                    <Shield />
                  </EmptyMedia>
                  <EmptyTitle>No roles yet</EmptyTitle>
                  <EmptyDescription>
                    Create a role to bundle permissions and assign it to members.
                  </EmptyDescription>
                </EmptyHeader>
                {newRoleButton ? <EmptyContent>{newRoleButton}</EmptyContent> : null}
              </Empty>
            ) : (
              /*
               * One container, one row per role. The permission set is NOT rendered here:
               * seventeen badges per role made every role look identical and pushed the
               * thing that distinguishes them (what they reach, and how many people hold
               * them) off the screen. The set is one click away in the dialog, clustered
               * by group, and the row carries the count as its summary.
               */
              <div className="divide-y divide-border overflow-hidden rounded-xl border border-border bg-card">
                {roles.map((role) => (
                  <div
                    key={role.id}
                    className="flex items-start gap-3 px-3 py-2"
                  >
                    <div className="min-w-0 flex-1 space-y-0.5">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="text-sm font-medium">{role.label}</span>
                        {role.system && (
                          <Badge variant="outline" className="text-[0.65rem]">
                            built-in
                          </Badge>
                        )}
                      </div>
                      <p className="text-xs tabular-nums text-muted-foreground">
                        {role.userCount} {role.userCount === 1 ? "member" : "members"} ·{" "}
                        {permissionSummary(role, catalog.length)}
                      </p>
                      {role.description && (
                        <p className="text-xs text-muted-foreground">{role.description}</p>
                      )}
                    </div>
                    <div className="flex shrink-0 items-center gap-1">
                      <Button variant="outline" size="sm" onClick={() => setEditingRole(role)}>
                        {canManageRoles ? "Edit" : "View"}
                      </Button>
                      {canManageRoles && !role.system && (
                        <Button
                          variant="ghost"
                          size="icon-sm"
                          aria-label={`Delete ${role.label}`}
                          disabled={role.userCount > 0}
                          title={
                            role.userCount > 0
                              ? "Reassign the members holding this role first"
                              : "Delete this role"
                          }
                          onClick={() => {
                            if (!confirm(`Delete the role "${role.label}"?`)) return
                            deleteRole.mutate(role.id, {
                              onSuccess: () => toast.success("Role deleted"),
                              onError: (err: any) =>
                                toast.error(err.response?.data?.error?.message ?? err.message),
                            })
                          }}
                        >
                          <Trash2 className="size-3.5" />
                        </Button>
                      )}
                    </div>
                  </div>
                ))}
              </div>
            )}
          </Section>

          {(creating || editingRole) && (
            <RoleDialog
              key={editingRole?.id ?? "new"}
              open
              onOpenChange={(open) => {
                if (!open) {
                  setCreating(false)
                  setEditingRole(null)
                }
              }}
              catalog={catalog}
              templates={templates}
              role={editingRole ?? undefined}
              canManage={canManageRoles}
            />
          )}
        </TabsContent>

        <TabsContent value="workspaces" className={tabContent}>
          <WorkspacesSection creating={editingWorkspace} onCreatingChange={setEditingWorkspace} />
        </TabsContent>
      </Tabs>
    </div>
  )
}
