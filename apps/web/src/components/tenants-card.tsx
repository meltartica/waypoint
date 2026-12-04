import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import { Building2, Trash2 } from "lucide-react"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card"
import { Empty, EmptyDescription, EmptyHeader, EmptyTitle } from "@/components/ui/empty"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"
import { Skeleton } from "@/components/ui/skeleton"
import { useState } from "react"
import api from "@/lib/api"
import { toast } from "@/lib/notify"
import { useUsers } from "@/hooks/useApi"

interface TenantRow {
  id: string
  name: string
  slug: string
  active: boolean
  users: number
  accounts: number
}

interface TenantPayload {
  tenants: TenantRow[]
  sharedAccounts: number
  instanceLevelUsers: number
}

interface AccountRow {
  id: string
  nickname: string | null
  provider: string
  tenantId: string | null
}

/**
 * Tenants: named account pools.
 *
 * The two defaults are stated on the card because they are the whole reason this feature
 * is safe to add to a running install: an account with no tenant is reachable by everyone,
 * and a user with no tenant may reach every account. Said out loud, nobody has to discover
 * it by experiment.
 */
export function TenantsCard() {
  const qc = useQueryClient()
  const [name, setName] = useState("")
  const [userId, setUserId] = useState("")
  const [accountId, setAccountId] = useState("")

  const { data, isLoading, isError } = useQuery({
    queryKey: ["tenants"],
    queryFn: () => api.get("/tenants").then((r) => r.data.data as TenantPayload),
  })
  const { data: users } = useUsers()
  const { data: accounts } = useQuery({
    queryKey: ["accounts-for-tenants"],
    queryFn: () =>
      api.get("/accounts").then((r) => r.data.data as AccountRow[]),
  })

  const invalidate = () => {
    qc.invalidateQueries({ queryKey: ["tenants"] })
    qc.invalidateQueries({ queryKey: ["accounts-for-tenants"] })
  }

  const create = useMutation({
    mutationFn: () => api.post("/tenants", { name }).then((r) => r.data),
    onSuccess: () => {
      toast.success("Tenant created")
      setName("")
      invalidate()
    },
    onError: (err: any) => toast.error(err.response?.data?.error?.message ?? err.message),
  })

  const remove = useMutation({
    mutationFn: (id: string) => api.delete(`/tenants/${id}`).then((r) => r.data.data),
    onSuccess: (result: any) => {
      // Saying what happened to the members matters: "delete the tenant" reads like
      // "delete everything in it", and it does the opposite.
      toast.success(
        `Deleted ${result.deleted}. ${result.usersMovedToShared} user(s) and ${result.accountsMovedToShared} account(s) moved to the shared pool.`,
      )
      invalidate()
    },
    onError: (err: any) => toast.error(err.response?.data?.error?.message ?? err.message),
  })

  const assignUser = useMutation({
    mutationFn: ({ tenantId, userId }: { tenantId: string; userId: string }) =>
      api.put(`/tenants/${tenantId}/users/${userId}`, { tenantId }).then((r) => r.data),
    onSuccess: () => {
      toast.success("User assigned")
      invalidate()
    },
    onError: (err: any) => toast.error(err.response?.data?.error?.message ?? err.message),
  })

  const assignAccount = useMutation({
    mutationFn: ({ tenantId, accountId, clear }: { tenantId: string; accountId: string; clear?: boolean }) =>
      api.put(`/tenants/${tenantId}/accounts/${accountId}`, { clear }).then((r) => r.data),
    onSuccess: () => {
      toast.success("Account pool updated")
      invalidate()
    },
    onError: (err: any) => toast.error(err.response?.data?.error?.message ?? err.message),
  })

  return (
    <Card className="mt-6">
      <CardHeader>
        <CardTitle className="flex items-center gap-2 text-base">
          <Building2 size={16} /> Tenants
        </CardTitle>
        <CardDescription>
          A tenant is a named pool of provider accounts. An account with no tenant is{" "}
          <strong>shared</strong> and reachable by everyone; a user with no tenant is an
          instance-level operator who may reach every account. A tenant scopes which accounts
          a caller routes through, not who can see the dashboard.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        {isLoading ? (
          <Skeleton className="h-20 w-full" />
        ) : isError ? (
          <p className="text-sm text-destructive">Could not load tenants.</p>
        ) : (
          <>
            <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
              <Badge variant="secondary">{data?.sharedAccounts ?? 0} shared accounts</Badge>
              <Badge variant="secondary">{data?.instanceLevelUsers ?? 0} instance-level users</Badge>
            </div>

            {(data?.tenants ?? []).length === 0 ? (
              <Empty className="border-0 p-4">
                <EmptyHeader>
                  <EmptyTitle>No tenants</EmptyTitle>
                  <EmptyDescription>
                    Every account is shared and every user reaches all of them.
                  </EmptyDescription>
                </EmptyHeader>
              </Empty>
            ) : (
              <div className="space-y-2">
                {data!.tenants.map((tenant) => (
                  <div key={tenant.id} className="flex flex-wrap items-center gap-2 rounded-md border p-3">
                    <span className="font-medium">{tenant.name}</span>
                    <code className="text-xs text-muted-foreground">{tenant.slug}</code>
                    {!tenant.active ? <Badge variant="secondary">inactive</Badge> : null}
                    <span className="text-xs text-muted-foreground tabular-nums">
                      {tenant.users} users, {tenant.accounts} accounts
                    </span>
                    <Button
                      variant="ghost"
                      size="icon"
                      className="ml-auto h-8 w-8"
                      onClick={() => remove.mutate(tenant.id)}
                      disabled={remove.isPending}
                    >
                      <Trash2 size={14} />
                    </Button>
                  </div>
                ))}
              </div>
            )}
          </>
        )}

        <div className="grid gap-2 border-t pt-4 sm:grid-cols-2">
          <div className="space-y-2">
            <Label htmlFor="tenant-name" className="text-xs">
              New tenant name
            </Label>
            <div className="flex gap-2">
              <Input id="tenant-name" value={name} placeholder="Engineering" onChange={(e) => setName(e.target.value)} />
              <Button size="sm" onClick={() => create.mutate()} disabled={create.isPending || !name.trim()}>
                Add
              </Button>
            </div>
          </div>

          <div className="space-y-2">
            <Label htmlFor="tenant-user" className="text-xs">
              Put a user in a tenant
            </Label>
            <div className="flex gap-2">
              <Select
                id="tenant-user"
                items={[
                  { value: "", label: "Choose a user" },
                  ...(users ?? []).map((u: any) => ({
                    value: u.id as string,
                    label: `${u.email}${u.tenantId ? ` (${u.tenantId})` : ""}`,
                  })),
                ]}
                value={userId}
                onValueChange={(value) => setUserId(value ?? "")}
              >
                <SelectTrigger className="w-full">
                  <SelectValue placeholder="Choose a user" />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="">Choose a user</SelectItem>
                  {(users ?? []).map((u: any) => (
                    <SelectItem key={u.id} value={u.id}>
                      {u.email}
                      {u.tenantId ? ` (${u.tenantId})` : ""}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
              <Button
                size="sm"
                variant="outline"
                disabled={!userId}
                onClick={() => {
                  const tenantId = (data?.tenants ?? [])[0]?.id
                  if (!tenantId) {
                    toast.error("Create a tenant first.")
                    return
                  }
                  assignUser.mutate({ tenantId, userId })
                }}
              >
                Assign
              </Button>
            </div>
          </div>

          <div className="space-y-2 sm:col-span-2">
            <Label htmlFor="tenant-account" className="text-xs">
              Move an account into a tenant, or back to the shared pool
            </Label>
            <div className="flex flex-wrap gap-2">
              <Select
                id="tenant-account"
                items={[
                  { value: "", label: "Choose an account" },
                  ...(accounts ?? []).map((a) => ({
                    value: a.id,
                    label: `${a.nickname ?? a.provider} (${a.provider})${a.tenantId ? " - in a tenant" : " - shared"}`,
                  })),
                ]}
                value={accountId}
                onValueChange={(value) => setAccountId(value ?? "")}
              >
                <SelectTrigger>
                  <SelectValue placeholder="Choose an account" />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="">Choose an account</SelectItem>
                  {(accounts ?? []).map((a) => (
                    <SelectItem key={a.id} value={a.id}>
                      {a.nickname ?? a.provider} ({a.provider})
                      {a.tenantId ? " - in a tenant" : " - shared"}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
              <Select
                id="tenant-target"
                items={[
                  { value: "", label: "Shared pool" },
                  ...(data?.tenants ?? []).map((t) => ({
                    value: t.id,
                    label: t.name,
                  })),
                ]}
                value=""
                onValueChange={(value) => {
                  if (!accountId) {
                    toast.error("Choose an account first.")
                    return
                  }
                  const tenantId = value ?? ""
                  assignAccount.mutate({
                    tenantId,
                    accountId,
                    clear: tenantId === "",
                  })
                }}
              >
                <SelectTrigger>
                  <SelectValue placeholder="Shared pool" />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="">Shared pool</SelectItem>
                  {(data?.tenants ?? []).map((t) => (
                    <SelectItem key={t.id} value={t.id}>
                      {t.name}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
          </div>
        </div>
      </CardContent>
    </Card>
  )
}

