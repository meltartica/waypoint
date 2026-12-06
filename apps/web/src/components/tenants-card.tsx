/**
 * Tenants: named pools of provider accounts.
 *
 * This was a Card holding its own title, a four-sentence description, the list, and three
 * inline forms - create, assign a user, move an account - stacked under it. On the Users
 * page that read as a second page inside a page: the section had a heading, the card had a
 * heading, and the forms were always on screen whether or not anyone was editing.
 *
 * Now it is a `Section`: the heading is the page's, the list is one row per tenant, and the
 * three writes live behind one responsive sheet (a drawer on a phone). The single fact that
 * makes the feature safe to switch on - an account with no tenant is shared - is kept, in
 * one sentence rather than four.
 */
import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Building2, Plus, Trash2 } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Skeleton } from "@/components/ui/skeleton";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import {
  ResponsiveDialog,
  ResponsiveDialogContent,
  ResponsiveDialogFooter,
  ResponsiveDialogHeader,
  ResponsiveDialogTitle,
} from "@/components/ui/responsive-dialog";
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "@/components/ui/empty";
import { Section, SectionHeader } from "@/components/section";
import api from "@/lib/api";
import { toast } from "@/lib/notify";
import { useUsers } from "@/hooks/useApi";

interface TenantRow {
  id: string;
  name: string;
  slug: string;
  active: boolean;
  users: number;
  accounts: number;
}

interface TenantPayload {
  tenants: TenantRow[];
  sharedAccounts: number;
  instanceLevelUsers: number;
}

interface AccountRow {
  id: string;
  nickname: string | null;
  provider: string;
  tenantId: string | null;
}

export function TenantsSection({ className }: { className?: string }) {
  const qc = useQueryClient();
  const [editing, setEditing] = useState(false);

  const { data, isLoading, isError } = useQuery({
    queryKey: ["tenants"],
    queryFn: () => api.get("/tenants").then((r) => r.data.data as TenantPayload),
  });

  const invalidate = () => {
    qc.invalidateQueries({ queryKey: ["tenants"] });
    qc.invalidateQueries({ queryKey: ["accounts-for-tenants"] });
  };

  const remove = useMutation({
    mutationFn: (id: string) => api.delete(`/tenants/${id}`).then((r) => r.data.data),
    onSuccess: (result: any) => {
      // Saying what happened to the members matters: "delete the tenant" reads like
      // "delete everything in it", and it does the opposite.
      toast.success(
        `Deleted ${result.deleted}. ${result.usersMovedToShared} user(s) and ${result.accountsMovedToShared} account(s) moved to the shared pool.`,
      );
      invalidate();
    },
    onError: (err: any) => toast.error(err.response?.data?.error?.message ?? err.message),
  });

  const tenants = data?.tenants ?? [];

  return (
    <Section className={className}>
      <SectionHeader
        title="Tenants"
        meta={
          data ? (
            <>
              {tenants.length} {tenants.length === 1 ? "tenant" : "tenants"} ·{" "}
              {data.sharedAccounts} shared accounts
            </>
          ) : undefined
        }
        actions={
          <Button size="sm" onClick={() => setEditing(true)}>
            <Plus className="size-3.5" />
            New tenant
          </Button>
        }
      />

      {isLoading ? (
        <Skeleton className="h-16 w-full" />
      ) : isError ? (
        <p className="text-sm text-destructive">Could not load tenants.</p>
      ) : tenants.length === 0 ? (
        <Empty className="w-full border py-10">
          <EmptyHeader>
            <EmptyMedia variant="icon">
              <Building2 className="size-4" />
            </EmptyMedia>
            <EmptyTitle>No tenants</EmptyTitle>
            <EmptyDescription>
              Every account is shared and every user reaches all of them.
            </EmptyDescription>
          </EmptyHeader>
        </Empty>
      ) : (
        <div className="divide-y divide-border overflow-hidden rounded-xl border bg-card">
          {tenants.map((tenant) => (
            <div key={tenant.id} className="flex items-center gap-3 px-3 py-2.5">
              <div className="min-w-0 flex-1">
                <p className="flex flex-wrap items-center gap-2 text-sm font-medium">
                  <span className="truncate">{tenant.name}</span>
                  <code className="truncate text-[11px] text-muted-foreground">{tenant.slug}</code>
                  {!tenant.active ? (
                    <Badge variant="secondary" className="text-[10px] font-normal">
                      inactive
                    </Badge>
                  ) : null}
                </p>
                <p className="text-[11px] text-muted-foreground tabular-nums">
                  {tenant.users} user{tenant.users === 1 ? "" : "s"} · {tenant.accounts} account
                  {tenant.accounts === 1 ? "" : "s"}
                </p>
              </div>
              <Button
                variant="ghost"
                size="icon-sm"
                title="Delete this tenant"
                aria-label={`Delete ${tenant.name}`}
                onClick={() => remove.mutate(tenant.id)}
                disabled={remove.isPending}
              >
                <Trash2 className="size-3.5" />
              </Button>
            </div>
          ))}
        </div>
      )}

      {editing ? (
        <TenantEditor tenants={tenants} onClose={() => setEditing(false)} onSaved={invalidate} />
      ) : null}
    </Section>
  );
}

/**
 * Create a tenant, and move people or accounts into one.
 *
 * One sheet for the three writes because they are one task - "set up a pool" - and none of
 * them is worth its own dialog on a page that already has two.
 */
function TenantEditor({
  tenants,
  onClose,
  onSaved,
}: {
  tenants: TenantRow[];
  onClose: () => void;
  onSaved: () => void;
}) {
  const [name, setName] = useState("");
  const [userId, setUserId] = useState("");
  const [userTenant, setUserTenant] = useState("");
  const [accountId, setAccountId] = useState("");
  const [accountTenant, setAccountTenant] = useState("");

  const { data: users } = useUsers();
  const { data: accounts } = useQuery({
    queryKey: ["accounts-for-tenants"],
    queryFn: () => api.get("/accounts").then((r) => r.data.data as AccountRow[]),
  });

  const done = (message: string) => {
    toast.success(message);
    onSaved();
  };
  const fail = (err: any) => toast.error(err?.response?.data?.error?.message ?? err?.message);

  const create = useMutation({
    mutationFn: () => api.post("/tenants", { name: name.trim() }).then((r) => r.data),
    onSuccess: () => {
      setName("");
      done("Tenant created");
    },
    onError: fail,
  });

  const assignUser = useMutation({
    mutationFn: () =>
      api.put(`/tenants/${userTenant}/users/${userId}`, { tenantId: userTenant }).then((r) => r.data),
    onSuccess: () => {
      setUserId("");
      done("User assigned");
    },
    onError: fail,
  });

  const assignAccount = useMutation({
    mutationFn: () =>
      api
        .put(`/tenants/${accountTenant}/accounts/${accountId}`, { clear: accountTenant === "" })
        .then((r) => r.data),
    onSuccess: () => {
      setAccountId("");
      done("Account pool updated");
    },
    onError: fail,
  });

  const tenantItems = tenants.map((t) => ({ value: t.id, label: t.name }));

  return (
    <ResponsiveDialog open onOpenChange={(open) => !open && onClose()}>
      <ResponsiveDialogContent className="sm:max-w-md">
        <ResponsiveDialogHeader>
          <ResponsiveDialogTitle>Tenants</ResponsiveDialogTitle>
        </ResponsiveDialogHeader>

        <div className="min-h-0 flex-1 space-y-5 overflow-y-auto px-4 pt-3 pb-4 sm:px-0 sm:pt-0 sm:pb-0">
          <div className="grid gap-1.5">
            <Label htmlFor="tenant-name">New tenant</Label>
            <div className="flex gap-2">
              <Input
                id="tenant-name"
                value={name}
                placeholder="Engineering"
                onChange={(e) => setName(e.target.value)}
              />
              <Button
                size="sm"
                onClick={() => create.mutate()}
                disabled={create.isPending || !name.trim()}
              >
                Add
              </Button>
            </div>
          </div>

          {tenants.length === 0 ? (
            <p className="text-xs text-muted-foreground">
              Create one first, then people and accounts can be moved into it.
            </p>
          ) : (
            <>
              <div className="grid gap-1.5">
                <Label>Put a user in a tenant</Label>
                <div className="flex gap-2">
                  <Select
                    items={(users ?? []).map((u: any) => ({ value: u.id as string, label: u.email }))}
                    value={userId}
                    onValueChange={(v) => setUserId(v ?? "")}
                  >
                    <SelectTrigger className="min-w-0 flex-1">
                      <SelectValue placeholder="User" />
                    </SelectTrigger>
                    <SelectContent>
                      {(users ?? []).map((u: any) => (
                        <SelectItem key={u.id} value={u.id}>
                          {u.email}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                  <Select items={tenantItems} value={userTenant} onValueChange={(v) => setUserTenant(v ?? "")}>
                    <SelectTrigger className="w-32 shrink-0">
                      <SelectValue placeholder="Tenant" />
                    </SelectTrigger>
                    <SelectContent>
                      {tenants.map((t) => (
                        <SelectItem key={t.id} value={t.id}>
                          {t.name}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={!userId || !userTenant || assignUser.isPending}
                    onClick={() => assignUser.mutate()}
                  >
                    Assign
                  </Button>
                </div>
              </div>

              <div className="grid gap-1.5">
                <Label>Move an account</Label>
                <div className="flex gap-2">
                  <Select
                    items={(accounts ?? []).map((a) => ({
                      value: a.id,
                      label: `${a.nickname ?? a.provider} (${a.provider})`,
                    }))}
                    value={accountId}
                    onValueChange={(v) => setAccountId(v ?? "")}
                  >
                    <SelectTrigger className="min-w-0 flex-1">
                      <SelectValue placeholder="Account" />
                    </SelectTrigger>
                    <SelectContent>
                      {(accounts ?? []).map((a) => (
                        <SelectItem key={a.id} value={a.id}>
                          {a.nickname ?? a.provider} ({a.provider})
                          {a.tenantId ? " - in a tenant" : " - shared"}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                  <Select
                    items={[{ value: "shared", label: "Shared pool" }, ...tenantItems]}
                    value={accountTenant}
                    onValueChange={(v) => setAccountTenant(v ?? "")}
                  >
                    <SelectTrigger className="w-32 shrink-0">
                      <SelectValue placeholder="Shared pool" />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="shared">Shared pool</SelectItem>
                      {tenants.map((t) => (
                        <SelectItem key={t.id} value={t.id}>
                          {t.name}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={!accountId || !accountTenant || assignAccount.isPending}
                    onClick={() => assignAccount.mutate()}
                  >
                    Move
                  </Button>
                </div>
              </div>
            </>
          )}
        </div>

        <ResponsiveDialogFooter>
          <Button variant="outline" onClick={onClose}>
            Done
          </Button>
        </ResponsiveDialogFooter>
      </ResponsiveDialogContent>
    </ResponsiveDialog>
  );
}
