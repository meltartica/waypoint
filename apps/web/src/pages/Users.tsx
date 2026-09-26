import { useMemo, useState } from "react"
import {
  useAssignRole,
  useCreateRole,
  useDeleteRole,
  useDeleteUser,
  useMe,
  useRoles,
  useUpdateRole,
  useUsers,
  type RoleRow,
  type UserRow,
} from "@/hooks/useApi"
import { hasPermission, WILDCARD } from "@waypoint/types"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import {
  createAppColumnHelper,
  DataTable,
  SortableHeader,
} from "@/components/data-table"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"
import { Separator } from "@/components/ui/separator"
import { Skeleton } from "@/components/ui/skeleton"
import { Toggle } from "@/components/ui/toggle"
import { Check, Lock, Plus, Shield, Trash2, Users as UsersIcon, X } from "lucide-react"
import { toast } from "sonner"

/**
 * Permission badges.
 *
 * The catalog is grouped rather than shown as one flat list of sixteen: the
 * groups are how you find "the one that lets them see quota" without reading
 * every key. Each badge is a real toggle, and its title states what activating
 * it actually allows, because a bare key like `usage.viewAll` is not
 * self-explanatory.
 */
function PermissionBadges({
  permissions,
  catalog,
  onToggle,
  disabled,
  wildcard,
}: {
  permissions: string[]
  catalog: { key: string; label: string; description: string; group: string }[]
  onToggle?: (key: string, next: boolean) => void
  disabled?: boolean
  /** Role holds `*`: every badge reads as active and toggling is off. */
  wildcard?: boolean
}) {
  const [groupFilter, setGroupFilter] = useState<string>("all")
  const groups = useMemo(() => {
    const seen = new Map<string, string>()
    for (const p of catalog) if (!seen.has(p.group)) seen.set(p.group, p.group)
    return [...seen.keys()]
  }, [catalog])

  const visible = groupFilter === "all" ? catalog : catalog.filter((p) => p.group === groupFilter)

  return (
    <div className="space-y-3">
      {onToggle && (
        <div className="flex flex-wrap gap-1">
          <Button
            type="button"
            size="sm"
            variant={groupFilter === "all" ? "secondary" : "ghost"}
            onClick={() => setGroupFilter("all")}
          >
            All
          </Button>
          {groups.map((g) => (
            <Button
              key={g}
              type="button"
              size="sm"
              variant={groupFilter === g ? "secondary" : "ghost"}
              onClick={() => setGroupFilter(g)}
              className="capitalize"
            >
              {g.replace("access", "Users & keys")}
            </Button>
          ))}
        </div>
      )}
      <div className="flex flex-wrap gap-1.5">
        {visible.map((p) => {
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
      {wildcard && (
        <p className="text-xs text-muted-foreground">
          This role holds the wildcard permission, so it passes every check — including permissions
          added in future versions. Every badge is active and cannot be toggled individually.
        </p>
      )}
    </div>
  )
}

/** Create or edit a role. */
function RoleDialog({
  catalog,
  templates,
  role,
  open,
  onOpenChange,
}: {
  catalog: { key: string; label: string; description: string; group: string }[]
  templates: { id: string; label: string; description: string; permissions: string[] }[]
  /** Absent when creating. */
  role?: RoleRow
  open: boolean
  onOpenChange: (open: boolean) => void
}) {
  const editing = Boolean(role)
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
          <DialogTitle>{editing ? `Edit ${role?.label}` : "New role"}</DialogTitle>
          <DialogDescription>
            {editing
              ? "Changes apply immediately to everyone holding this role."
              : "Start from a template, then adjust the permissions you need."}
          </DialogDescription>
        </DialogHeader>

        <div className="space-y-4">
          {!editing && (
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
                  "Templates are only a starting point — every permission below stays editable."}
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
              onToggle={isWildcard ? undefined : toggle}
              wildcard={isWildcard}
            />
          </div>

          <div className="flex justify-end gap-2">
            <Button type="button" variant="ghost" onClick={() => onOpenChange(false)}>
              Cancel
            </Button>
            <Button
              type="button"
              onClick={submit}
              disabled={busy || !label.trim() || (!editing && !name.trim())}
            >
              {busy ? "Saving…" : editing ? "Save changes" : "Create role"}
            </Button>
          </div>
        </div>
      </DialogContent>
    </Dialog>
  )
}

function wildcardOrCount(permissions: string[], total: number): number {
  return permissions.includes(WILDCARD) ? total : permissions.length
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
              <SelectTrigger className="w-44" size="sm">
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
      helper.display({
        id: "actions",
        header: () => null,
        cell: ({ row }) => {
          const u = row.original
          return (
            <div className="flex justify-end">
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
  const { data: users, isLoading: usersLoading } = useUsers()
  const { data: roleData, isLoading: rolesLoading } = useRoles()
  const assignRole = useAssignRole()
  const deleteUser = useDeleteUser()
  const deleteRole = useDeleteRole()

  const [editingRole, setEditingRole] = useState<RoleRow | null>(null)
  const [creating, setCreating] = useState(false)

  const catalog = roleData?.catalog.permissions ?? []
  const templates = roleData?.catalog.templates ?? []
  const roles = roleData?.roles ?? []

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

  return (
    <div className="space-y-6">
      <Card>
        <CardHeader className="pb-3">
          <div className="flex items-center justify-between">
            <div>
              <CardTitle className="flex items-center gap-2 text-base">
                <UsersIcon className="size-4" />
                Users
              </CardTitle>
              <CardDescription>
                Everyone who can reach this gateway. Their role decides what they can do.
              </CardDescription>
            </div>
          </div>
        </CardHeader>
        <CardContent className="p-4">
          <DataTable
            columns={userColumns}
            data={users ?? []}
            loading={usersLoading}
            emptyLabel="No users yet."
            getRowId={(row) => row.id}
          />
        </CardContent>
      </Card>

      <Card>
        <CardHeader className="pb-3">
          <div className="flex items-start justify-between gap-3">
            <div>
              <CardTitle className="flex items-center gap-2 text-base">
                <Shield className="size-4" />
                Roles
              </CardTitle>
              <CardDescription>
                A role is a named bundle of permissions. Edit one and everyone holding it changes.
              </CardDescription>
            </div>
            {canManageRoles && (
              <Button size="sm" onClick={() => setCreating(true)}>
                <Plus className="size-3.5" />
                New role
              </Button>
            )}
          </div>
        </CardHeader>
        <CardContent className="space-y-3">
          {rolesLoading ? (
            <Skeleton className="h-24 w-full" />
          ) : (
            roles.map((role) => (
              <div key={role.id} className="rounded-lg border p-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="text-sm font-semibold">{role.label}</span>
                    {role.system && (
                      <Badge variant="outline" className="text-[0.65rem]">
                        built-in
                      </Badge>
                    )}
                    <span className="text-xs text-muted-foreground">
                      {role.userCount} {role.userCount === 1 ? "user" : "users"} ·{" "}
                      {wildcardOrCount(role.permissions, catalog.length)} of {catalog.length}{" "}
                      permissions
                    </span>
                  </div>
                  <div className="flex items-center gap-1">
                    {canManageRoles && (
                      <Button variant="outline" size="sm" onClick={() => setEditingRole(role)}>
                        Edit
                      </Button>
                    )}
                    {canManageRoles && !role.system && (
                      <Button
                        variant="ghost"
                        size="icon-sm"
                        aria-label={`Delete ${role.label}`}
                        disabled={role.userCount > 0}
                        title={
                          role.userCount > 0
                            ? "Reassign the users holding this role first"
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
                {role.description && (
                  <p className="mt-1 text-xs text-muted-foreground">{role.description}</p>
                )}
                <div className="mt-2">
                  <PermissionBadges
                    permissions={role.permissions}
                    catalog={catalog}
                    wildcard={role.isWildcard}
                    disabled
                  />
                </div>
              </div>
            ))
          )}
        </CardContent>
      </Card>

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
        />
      )}
    </div>
  )
}
