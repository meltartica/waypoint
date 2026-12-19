/**
 * Create an account for someone else, with the role picked before the account exists.
 *
 * Registration is first-run only, so before this the operator of a deployment could not add
 * a second person at all. The role is the point of the form: a "Chat only" role has no
 * console permission, and choosing it here is how somebody gets the chat shell and nothing
 * else from their first sign-in.
 *
 * A drawer on a phone, a dialog on a desktop - the same `ResponsiveDialog` the MCP and alias
 * forms use, because four fields are shorter than half a screen and the sheet should stop
 * where its content does.
 */
import { useState } from "react"
import { useMutation, useQueryClient } from "@tanstack/react-query"
import { Loader2Icon } from "lucide-react"
import api from "@/lib/api"
import { toast } from "@/lib/notify"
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
  ResponsiveDialogFooter,
  ResponsiveDialogHeader,
  ResponsiveDialogTitle,
} from "@/components/ui/responsive-dialog"

export function CreateUserDialog({
  open,
  onOpenChange,
  roles,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  roles: { id: string; label: string; description?: string | null }[]
}) {
  const qc = useQueryClient()
  const [username, setUsername] = useState("")
  const [email, setEmail] = useState("")
  const [name, setName] = useState("")
  const [password, setPassword] = useState("")
  const [roleId, setRoleId] = useState("")

  const create = useMutation({
    mutationFn: () =>
      api
        .post("/users", {
          username: username.trim(),
          email: email.trim(),
          name: name.trim() || undefined,
          password,
          roleId,
        })
        .then((r) => r.data),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["users"] })
      toast.success("Account created")
      onOpenChange(false)
      setUsername("")
      setEmail("")
      setName("")
      setPassword("")
      setRoleId("")
    },
    // The server's message is the useful one ("already has an account", "Role not found").
    onError: (err: any) => toast.error(err?.response?.data?.error?.message ?? err?.message),
  })

  const submit = () => {
    const trimmedUsername = username.trim()
    if (!/^[a-z0-9._-]{3,32}$/.test(trimmedUsername)) {
      return toast.error("Username must be 3-32 lowercase letters, numbers, dots, underscores, or hyphens")
    }
    if (!email.trim()) return toast.error("An email address is required")
    if (password.length < 8) return toast.error("The password needs at least 8 characters")
    if (!roleId) return toast.error("Pick a role")
    create.mutate()
  }

  const items = roles.map((role) => ({ value: role.id, label: role.label }))

  return (
    <ResponsiveDialog open={open} onOpenChange={onOpenChange}>
      <ResponsiveDialogContent className="sm:max-w-md">
        <ResponsiveDialogHeader>
          <ResponsiveDialogTitle>New account</ResponsiveDialogTitle>
        </ResponsiveDialogHeader>

        {/* The body pads for the drawer and not for the dialog, which already does. */}
        <div className="min-h-0 flex-1 overflow-y-auto px-4 pt-3 pb-4 sm:px-0 sm:pt-0 sm:pb-0">
          <div className="grid gap-3">
            <div className="grid gap-1.5">
              <Label htmlFor="new-user-username">Username</Label>
              <Input
                id="new-user-username"
                value={username}
                onChange={(e) => setUsername(e.target.value)}
                placeholder="person"
                autoComplete="off"
              />
              <p className="text-xs text-muted-foreground">
                3-32 lowercase letters, numbers, dots, underscores, or hyphens.
              </p>
            </div>

            <div className="grid gap-1.5">
              <Label htmlFor="new-user-email">Email</Label>
              <Input
                id="new-user-email"
                type="email"
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                placeholder="person@example.com"
                autoComplete="off"
              />
            </div>

            <div className="grid gap-1.5">
              <Label htmlFor="new-user-name">Name</Label>
              <Input
                id="new-user-name"
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder="Optional"
              />
            </div>

            <div className="grid gap-1.5">
              <Label htmlFor="new-user-password">Password</Label>
              <Input
                id="new-user-password"
                type="password"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                placeholder="At least 8 characters"
                autoComplete="new-password"
              />
            </div>

            <div className="grid gap-1.5">
              <Label>Role</Label>
              <Select items={items} value={roleId} onValueChange={(v) => v && setRoleId(v)}>
                <SelectTrigger className="w-full">
                  <SelectValue placeholder="Pick a role" />
                </SelectTrigger>
                <SelectContent>
                  {roles.map((role) => (
                    <SelectItem key={role.id} value={role.id}>
                      {role.label}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
              {/*
                The role decides what the account can reach, and the two extremes are worth
                naming: "Chat" has no console permission, so this person lands in the
                chat shell and nothing else.
              */}
              <p className="text-xs text-muted-foreground">
                {roles.find((r) => r.id === roleId)?.description ??
                  "A Chat role signs in to chat and never sees the dashboard."}
              </p>
            </div>
          </div>
        </div>

        <ResponsiveDialogFooter>
          <Button variant="outline" onClick={() => onOpenChange(false)}>
            Cancel
          </Button>
          <Button onClick={submit} disabled={create.isPending}>
            {create.isPending && <Loader2Icon className="size-4 animate-spin" />}
            Create
          </Button>
        </ResponsiveDialogFooter>
      </ResponsiveDialogContent>
    </ResponsiveDialog>
  )
}
