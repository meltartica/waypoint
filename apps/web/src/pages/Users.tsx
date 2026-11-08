import { useMemo, useState } from "react"
import {
  useAssignRole,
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
import { TenantsCard } from "@/components/tenants-card"
import { Section, SectionHeader, SectionNote } from "@/components/section"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import {
  createAppColumnHelper,
  DataTable,
  SortableHeader,
} from "@/components/data-table"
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
import { Separator } from "@/components/ui/separator"
import { Skeleton } from "@/components/ui/skeleton"
import { Toggle } from "@/components/ui/toggle"
import { AlertTriangle, Check, Gauge, Lock, Plus, Shield, Trash2, Users as UsersIcon } from "lucide-react"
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
      {wildcard && (
        <p className="text-xs text-muted-foreground">
          This role holds the wildcard permission, so it passes every check, including permissions
          added in future versions. Every badge is active and cannot be toggled individually.
        </p>
      )}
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
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-2xl">
        <DialogHeader>
          <DialogTitle>{editing ? `${readOnly ? "View" : "Edit"} ${role?.label}` : "New role"}</DialogTitle>
          <DialogDescription>
            {editing
              ? readOnly
                ? "This role can be inspected but not changed with your permissions."
                : "Changes apply immediately to everyone holding this role."
              : "Start from a template, then adjust the permissions you need."}
          </DialogDescription>
        </DialogHeader>

        <div className="space-y-4">
          {!editing && !readOnly && (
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
              <p className="text-xs text-muted-foreground">
                {templates.find((t) => t.id === templateId)?.description ??
                  "Templates are only a starting point. Every permission below stays editable."}
              </p>
            </div>
          )}

          <div className="grid gap-3 sm:grid-cols-2">
            {!editing && (
              <div className="space-y-2">
                <Label htmlFor="role-name">Identifier</Label>
                <Input
                  id="role-name"
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  placeholder="ml-engineer"
                  disabled={readOnly}
                  className="font-mono text-sm"
                />
                <p className="text-xs text-muted-foreground">
                  Lowercase, used in the API. Not shown to users.
                </p>
              </div>
            )}
            <div className="space-y-2">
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

          <div className="space-y-2">
            <Label htmlFor="role-desc">Description</Label>
            <Input
              id="role-desc"
              value={description}
              onChange={(e) => setDescription(e.target.value)}
              placeholder="What this role is for"
              disabled={readOnly}
            />
          </div>

          <Separator />

          <div className="space-y-2">
            <div className="flex items-center justify-between">
              <Label>Permissions</Label>
              <span className="text-xs text-muted-foreground">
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
          </div>

          <div className="flex justify-end gap-2">
            <Button type="button" variant="ghost" onClick={() => onOpenChange(false)}>
              {readOnly ? "Close" : "Cancel"}
            </Button>
            {readOnly ? null : (
              <Button
                type="button"
                onClick={submit}
                disabled={busy || !label.trim() || (!editing && !name.trim())}
              >
                {busy ? "Saving…" : editing ? "Save changes" : "Create role"}
              </Button>
            )}
          </div>
        </div>
      </DialogContent>
    </Dialog>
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

        <div className="space-y-4">
          <div className="grid gap-3 @md/section:grid-cols-3">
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
        </div>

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
function useUserColumns({
  me,
  roles,
  roleItems,
  canManageUsers,
  assignRole,
  deleteUser,
}: {
  me?: { id: string }
  roles: RoleRow[]
  roleItems: Record<string, string>
  canManageUsers: boolean
  assignRole: ReturnType<typeof useAssignRole>
  deleteUser: ReturnType<typeof useDeleteUser>
}) {
  return useMemo(() => {
    const helper = createAppColumnHelper<UserRow>()

    return helper.columns([
      helper.accessor("email", {
        id: "user",
        header: ({ column }) => <SortableHeader column={column} title="User" />,
        cell: ({ row }) => {
          const u = row.original
          const isMe = u.id === me?.id
          return (
            <div className="min-w-0">
              <div className="flex items-center gap-2">
                <span className="text-sm font-medium">{u.name || u.email}</span>
                {isMe && <Badge variant="secondary">You</Badge>}
              </div>
              {u.name && <span className="text-xs text-muted-foreground">{u.email}</span>}
            </div>
          )
        },
      }),
      helper.accessor((row) => row.role?.label ?? "", {
        id: "role",
        header: ({ column }) => <SortableHeader column={column} title="Role" />,
        cell: ({ row }) => {
          const u = row.original
          return (
            <Select
              items={roleItems}
              value={u.role?.id ?? ""}
              onValueChange={(roleId) => {
                if (!roleId) return
                assignRole.mutate(
                  { userId: u.id, roleId },
                  {
                    onSuccess: () => toast.success("Role updated"),
                    onError: (err: any) =>
                      toast.error(err.response?.data?.error?.message ?? err.message),
                  },
                )
              }}
              disabled={!canManageUsers || assignRole.isPending}
            >
              {/*
                `w-full`, not a fixed `w-44`.

                The trigger was a hardcoded 176px inside a column sized `w-[18%]`,
                so once the column fell below that the control spilled out of its
                own cell — measured at a 390px viewport as a 47px overflow past the
                cell's right edge, which is what "columns collide" looks like. A
                fixed width cannot respect a proportional column; `w-full` makes
                the control follow its cell at every size.
              */}
              <SelectTrigger className="w-full" size="sm">
                <SelectValue placeholder="No role" />
              </SelectTrigger>
              <SelectContent>
                {roles.map((r) => (
                  <SelectItem key={r.id} value={r.id}>
                    {r.label}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          )
        },
        meta: { className: "w-[18%]" },
      }),
      helper.accessor("requestCount", {
        id: "requests",
        header: ({ column }) => <SortableHeader column={column} title="Requests" align="right" />,
        cell: ({ row }) => (
          <div className="text-right text-sm tabular-nums text-muted-foreground">
            {row.original.requestCount}
          </div>
        ),
        meta: { className: "w-[12%]" },
      }),
      /*
       * Quota, with this month's usage beside it. A limit with no figure next to it
       * does not tell an operator whether the limit is doing anything, and the
       * distinction that matters most is "no limit" (the dash) versus "limit of 0"
       * (which the API refuses to store at all).
       */
      helper.display({
        id: "quota",
        header: () => <span className="text-xs text-muted-foreground">Quota (this month)</span>,
        cell: ({ row }) => {
          const u = row.original
          const { budget, rateLimits } = u.quota
          return (
            <div className="text-xs">
              {budget ? (
                <div className="tabular-nums">
                  ${u.monthUsage.spentUsd.toFixed(4)} / ${budget.limitUsd.toFixed(2)}
                  <span className={budget.action === "warn" ? "text-muted-foreground" : ""}>
                    {budget.action === "warn" ? " (warn)" : ""}
                  </span>
                </div>
              ) : (
                <div className="text-muted-foreground">No spend limit</div>
              )}
              {rateLimits ? (
                <div className="text-muted-foreground">
                  {rateLimits.requests} req / {rateLimits.window}
                </div>
              ) : (
                <div className="text-muted-foreground">No request limit</div>
              )}
            </div>
          )
        },
        enableSorting: false,
        meta: { className: "w-[18%]" },
      }),
      helper.display({
        id: "actions",
        header: () => null,
        cell: ({ row }) => {
          const u = row.original
          return (
            <div className="flex justify-end gap-1">
              <QuotaDialog user={u} disabled={!canManageUsers} />
              <Button
                variant="ghost"
                size="icon-sm"
                aria-label={`Delete ${u.email}`}
                disabled={!canManageUsers || u.id === me?.id}
                onClick={() => {
                  if (!confirm(`Delete ${u.email}? Their requests and keys go too.`)) return
                  deleteUser.mutate(u.id, {
                    onSuccess: () => toast.success("User deleted"),
                    onError: (err: any) =>
                      toast.error(err.response?.data?.error?.message ?? err.message),
                  })
                }}
              >
                <Trash2 className="size-3.5" />
              </Button>
            </div>
          )
        },
        enableSorting: false,
        enableHiding: false,
        meta: { className: "w-[6%]" },
      }),
    ])
  }, [me, roles, roleItems, canManageUsers, assignRole, deleteUser])
}

export default function Users() {
  const { data: me } = useMe()
  const { data: users, isLoading: usersLoading, isError: usersError } = useUsers()
  const { data: roleData, isLoading: rolesLoading, isError: rolesError } = useRoles()
  const assignRole = useAssignRole()
  const deleteUser = useDeleteUser()
  const deleteRole = useDeleteRole()

  const [editingRole, setEditingRole] = useState<RoleRow | null>(null)
  const [creating, setCreating] = useState(false)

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

  const userColumns = useUserColumns({
    me,
    roles,
    roleItems,
    canManageUsers,
    assignRole,
    deleteUser,
  })

  /*
   * The page-level action belongs to the Roles section rather than the app header:
   * creating a role is the only thing this page creates, and the members above it
   * are created by registering rather than from here.
   */
  const newRoleButton = canManageRoles ? (
    <Button size="sm" onClick={() => setCreating(true)}>
      <Plus className="size-3.5" />
      New role
    </Button>
  ) : null

  return (
    <div className="w-full space-y-8">
      <Section>
        <SectionHeader
          title="Members"
          description="Everyone who can reach this gateway. Their role decides what they can do."
          meta={memberCount > 0 ? `${memberCount} ${memberCount === 1 ? "member" : "members"}` : undefined}
        />
        {usersError ? (
          <Empty className="border py-12">
            <EmptyHeader>
              <EmptyMedia variant="icon">
                <AlertTriangle />
              </EmptyMedia>
              <EmptyTitle>Could not load members</EmptyTitle>
              <EmptyDescription>This page needs permission to manage users.</EmptyDescription>
            </EmptyHeader>
          </Empty>
        ) : usersLoading ? (
          <div className="space-y-3">
            {Array.from({ length: 5 }).map((_, i) => (
              <Skeleton key={i} className="h-11 w-full" />
            ))}
          </div>
        ) : memberCount === 0 ? (
          <Empty className="border py-12">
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
          /*
           * The table draws its own frame, so this section adds none: a Card around
           * a bordered table around padded cells is three frames for one list.
           */
          <DataTable
            columns={userColumns}
            data={users ?? []}
            getRowId={(row) => row.id}
            /*
             * `pagination` is required whenever the list can exceed
             * `initialPageSize` (10 by default).
             *
             * `DataTable` always slices rows to the page size but only renders a
             * pager when this flag is set — so a longer list silently truncates
             * with nothing to click and nothing to scroll. `/models` hit exactly
             * that at 91 rows and read as "the table isn't scrollable".
             */
            pagination
            initialPageSize={25}
            /* User, role, requests, quota, actions. */
            minWidth={760}
          />
        )}
      </Section>

      <Section>
        <SectionHeader
          title="Roles"
          description="A role is a named bundle of permissions. Edit one and everyone holding it changes."
          meta={roles.length > 0 ? `${roles.length} ${roles.length === 1 ? "role" : "roles"}` : undefined}
          actions={newRoleButton}
        />
        <SectionNote>
          Built-in roles can be edited but not deleted, and a role still held by someone has to be
          emptied before it can be deleted.
        </SectionNote>
        {rolesError ? (
          <Empty className="border py-12">
            <EmptyHeader>
              <EmptyMedia variant="icon">
                <AlertTriangle />
              </EmptyMedia>
              <EmptyTitle>Could not load roles</EmptyTitle>
              <EmptyDescription>This page needs permission to manage users.</EmptyDescription>
            </EmptyHeader>
          </Empty>
        ) : rolesLoading ? (
          <div className="space-y-3">
            {Array.from({ length: 3 }).map((_, i) => (
              <Skeleton key={i} className="h-16 w-full" />
            ))}
          </div>
        ) : roles.length === 0 ? (
          <Empty className="border py-12">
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
                className="flex flex-col gap-3 px-4 py-3 sm:flex-row sm:items-center sm:justify-between"
              >
                <div className="min-w-0 space-y-1">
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
                    <p className="text-sm/relaxed text-muted-foreground text-pretty">
                      {role.description}
                    </p>
                  )}
                </div>
                <div className="flex shrink-0 items-center gap-2">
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

      {/* Tenants sit below the people they group: a pool is meaningless without members */}
      <TenantsCard />
    </div>
  )
}

