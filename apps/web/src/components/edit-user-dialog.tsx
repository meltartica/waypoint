import { useState } from "react"
import { Loader2Icon, Pencil } from "lucide-react"
import { toast } from "@/lib/notify"
import { useAssignRole, useUpdateUser, type UserRow } from "@/hooks/useApi"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select"
import {
  ResponsiveDialog,
  ResponsiveDialogContent,
  ResponsiveDialogDescription,
  ResponsiveDialogFooter,
  ResponsiveDialogHeader,
  ResponsiveDialogTitle,
} from "@/components/ui/responsive-dialog"

/**
 * Edit a member's basic details or replace their password.
 *
 * The dialog never receives or displays the existing password or its hash: the
 * password field is a write-only replacement that is left blank to keep it.
 */
export function EditUserDialog({
  user,
  disabled,
  roleItems,
}: {
  user: UserRow
  disabled?: boolean
  roleItems: Record<string, string>
}) {
  const [open, setOpen] = useState(false)
  const [name, setName] = useState(user.name ?? "")
  const [username, setUsername] = useState(user.username ?? "")
  const [email, setEmail] = useState(user.email)
  const [password, setPassword] = useState("")
  const [roleId, setRoleId] = useState(user.role?.id ?? "")
  const update = useUpdateUser()
  const assignRole = useAssignRole()
  const pending = update.isPending || assignRole.isPending

  const openDialog = () => {
    setName(user.name ?? "")
    setUsername(user.username ?? "")
    setEmail(user.email)
    setPassword("")
    setRoleId(user.role?.id ?? "")
    setOpen(true)
  }

  const submit = async () => {
    if (!email.trim()) return toast.error("An email address is required")
    const trimmedUsername = username.trim()
    if (trimmedUsername && !/^[a-z0-9._-]{3,32}$/.test(trimmedUsername)) {
      return toast.error("Username must be 3-32 lowercase letters, numbers, dots, underscores, or hyphens")
    }
    if (password && password.length < 8) {
      return toast.error("The new password needs at least 8 characters")
    }
    const body: { id: string; name: string; email: string; username?: string; password?: string } = {
      id: user.id,
      name: name.trim(),
      email: email.trim(),
    }
    if (trimmedUsername) body.username = trimmedUsername
    if (password) body.password = password
    const roleChanged = Boolean(roleId) && roleId !== (user.role?.id ?? "")
    try {
      await Promise.all([
        update.mutateAsync(body),
        ...(roleChanged ? [assignRole.mutateAsync({ userId: user.id, roleId })] : []),
      ])
      toast.success("User updated")
      setPassword("")
      setOpen(false)
    } catch (err: any) {
      toast.error(err?.response?.data?.error?.message ?? err?.message)
    }
  }

  return (
    <>
      <Button
        variant="ghost"
        size="icon-sm"
        title={`Edit ${user.email}`}
        aria-label={`Edit ${user.email}`}
        disabled={disabled}
        onClick={openDialog}
      >
        <Pencil className="size-3.5" />
      </Button>

      <ResponsiveDialog open={open} onOpenChange={setOpen}>
        <ResponsiveDialogContent className="sm:max-w-md">
          <ResponsiveDialogHeader>
            <ResponsiveDialogTitle>Edit user</ResponsiveDialogTitle>
            <ResponsiveDialogDescription>
              Update the name, email, role, or password.
            </ResponsiveDialogDescription>
          </ResponsiveDialogHeader>

          <div className="min-h-0 flex-1 overflow-x-hidden overflow-y-auto px-4 pt-3 pb-4 sm:-mx-2 sm:px-2 sm:pt-0 sm:pb-0">
            <div className="grid gap-3">
              <div className="grid gap-1.5">
                <Label htmlFor={`edit-user-name-${user.id}`}>Name</Label>
                <Input
                  id={`edit-user-name-${user.id}`}
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  placeholder="Optional"
                  autoComplete="off"
                />
              </div>

              <div className="grid gap-1.5">
                <Label htmlFor={`edit-user-username-${user.id}`}>Username</Label>
                <Input
                  id={`edit-user-username-${user.id}`}
                  value={username}
                  onChange={(e) => setUsername(e.target.value)}
                  placeholder="3-32 lowercase letters, numbers, . _ -"
                  autoComplete="off"
                />
                <p className="text-xs text-muted-foreground">
                  Lowercase letters, numbers, dots, underscores, or hyphens.
                </p>
              </div>

              <div className="grid gap-1.5">
                <Label htmlFor={`edit-user-email-${user.id}`}>Email</Label>
                <Input
                  id={`edit-user-email-${user.id}`}
                  type="email"
                  value={email}
                  onChange={(e) => setEmail(e.target.value)}
                  placeholder="person@example.com"
                  autoComplete="off"
                />
              </div>

              <div className="grid gap-1.5">
                <Label htmlFor={`edit-user-password-${user.id}`}>New password</Label>
                <Input
                  id={`edit-user-password-${user.id}`}
                  type="password"
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  placeholder="Leave blank to keep the current one"
                  autoComplete="new-password"
                />
              </div>

              <div className="grid gap-1.5">
                <Label>Role</Label>
                <Select
                  items={roleItems}
                  value={roleId}
                  onValueChange={(next) => next && setRoleId(next)}
                  disabled={disabled || pending}
                >
                  <SelectTrigger className="w-full">
                    <SelectValue placeholder="Pick a role" />
                  </SelectTrigger>
                  <SelectContent>
                    {Object.entries(roleItems).map(([id, label]) => (
                      <SelectItem key={id} value={id}>
                        {label}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
            </div>
          </div>

          <ResponsiveDialogFooter>
            <Button variant="outline" onClick={() => setOpen(false)}>
              Cancel
            </Button>
            <Button onClick={submit} disabled={pending || !email.trim()}>
              {pending && <Loader2Icon className="size-4 animate-spin" />}
              Save changes
            </Button>
          </ResponsiveDialogFooter>
        </ResponsiveDialogContent>
      </ResponsiveDialog>
    </>
  )
}
