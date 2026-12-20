/**
 * Workspaces: named pools of provider accounts.
 *
 * A Section with one row per workspace and a single responsive sheet for the writes:
 * create or rename with multi-select users and accounts, and move or copy accounts
 * between workspaces and the shared pool. An account with no workspace is shared -
 * the one fact that makes the feature safe to switch on.
 */
import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Building2, Pencil, Trash2 } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { ListSkeleton } from "@/components/loading-skeletons";
import { Checkbox } from "@/components/ui/checkbox";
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

interface WorkspaceRow {
  id: string;
  name: string;
  slug: string;
  active: boolean;
  users: number;
  accounts: number;
}

interface WorkspacePayload {
  workspaces: WorkspaceRow[];
  sharedAccounts: number;
  instanceLevelUsers: number;
}

interface AccountRow {
  id: string;
  nickname: string | null;
  provider: string;
  tenantId: string | null;
}

export function WorkspacesSection({
  className,
  creating,
  onCreatingChange,
}: {
  className?: string;
  creating: boolean;
  onCreatingChange: (open: boolean) => void;
}) {
  const qc = useQueryClient();
  const [editingWorkspace, setEditingWorkspace] = useState<WorkspaceRow | null>(null);

  const { data, isLoading, isError } = useQuery({
    queryKey: ["workspaces"],
    queryFn: () => api.get("/workspaces").then((r) => r.data.data as WorkspacePayload),
  });

  const invalidate = () => {
    qc.invalidateQueries({ queryKey: ["workspaces"] });
    qc.invalidateQueries({ queryKey: ["accounts-for-workspaces"] });
    qc.invalidateQueries({ queryKey: ["accounts"] });
    qc.invalidateQueries({ queryKey: ["users"] });
  };

  const remove = useMutation({
    mutationFn: (id: string) => api.delete(`/workspaces/${id}`).then((r) => r.data.data),
    onSuccess: (result: any) => {
      // Saying what happened to the members matters: "delete the workspace" reads like
      // "delete everything in it", and it does the opposite.
      toast.success(
        `Deleted ${result.deleted}. ${result.usersMovedToShared} user(s) and ${result.accountsMovedToShared} account(s) moved to the shared pool.`,
      );
      invalidate();
    },
    onError: (err: any) => toast.error(err.response?.data?.error?.message ?? err.message),
  });

  const workspaces = data?.workspaces ?? [];

  return (
    <Section className={className}>
      <SectionHeader title="Workspaces" />

      {isLoading ? (
        <ListSkeleton rows={3} leading="none" trailing="actions" />
      ) : isError ? (
        <p className="text-sm text-destructive">Could not load workspaces.</p>
      ) : workspaces.length === 0 ? (
        <Empty className="w-full border py-10">
          <EmptyHeader>
            <EmptyMedia variant="icon">
              <Building2 className="size-4" />
            </EmptyMedia>
            <EmptyTitle>No workspaces</EmptyTitle>
            <EmptyDescription>
              Every account is shared and every user reaches all of them.
            </EmptyDescription>
          </EmptyHeader>
        </Empty>
      ) : (
        <div className="divide-y divide-border overflow-hidden rounded-xl border bg-card">
          {workspaces.map((workspace) => (
            <div key={workspace.id} className="flex items-center gap-3 px-3 py-2.5">
              <div className="min-w-0 flex-1">
                <p className="flex flex-wrap items-center gap-2 text-sm font-medium">
                  <span className="truncate">{workspace.name}</span>
                  <code className="truncate text-[11px] text-muted-foreground">
                    {workspace.slug}
                  </code>
                  {!workspace.active ? (
                    <Badge variant="secondary" className="text-[10px] font-normal">
                      inactive
                    </Badge>
                  ) : null}
                </p>
                <p className="text-[11px] text-muted-foreground tabular-nums">
                  {workspace.users} user{workspace.users === 1 ? "" : "s"} · {workspace.accounts}{" "}
                  account{workspace.accounts === 1 ? "" : "s"}
                </p>
              </div>
              <Button
                variant="ghost"
                size="icon-sm"
                title="Rename this workspace"
                aria-label={`Rename ${workspace.name}`}
                onClick={() => setEditingWorkspace(workspace)}
                disabled={remove.isPending}
              >
                <Pencil className="size-3.5" />
              </Button>
              <Button
                variant="ghost"
                size="icon-sm"
                title="Delete this workspace"
                aria-label={`Delete ${workspace.name}`}
                onClick={() => remove.mutate(workspace.id)}
                disabled={remove.isPending}
              >
                <Trash2 className="size-3.5" />
              </Button>
            </div>
          ))}
        </div>
      )}

      {creating ? (
        <WorkspaceEditor
          key="new"
          workspaces={workspaces}
          onClose={() => onCreatingChange(false)}
          onSaved={invalidate}
        />
      ) : null}

      {editingWorkspace ? (
        <WorkspaceEditor
          key={editingWorkspace.id}
          workspace={editingWorkspace}
          workspaces={workspaces}
          onClose={() => setEditingWorkspace(null)}
          onSaved={invalidate}
        />
      ) : null}
    </Section>
  );
}

/**
 * Create or rename a workspace, and move people or accounts into one.
 *
 * Every field is visible as soon as the sheet opens: creating a workspace, assigning a
 * user and moving an account are one setup task, not three revealed steps.
 */
function toggleSelected(current: string[], id: string, checked: boolean): string[] {
  if (checked) return [...new Set([...current, id])];
  return current.filter((value) => value !== id);
}

function WorkspaceEditor({
  workspace,
  workspaces,
  onClose,
  onSaved,
}: {
  workspace?: WorkspaceRow;
  workspaces: WorkspaceRow[];
  onClose: () => void;
  onSaved: () => void;
}) {
  const isEdit = Boolean(workspace);
  const [name, setName] = useState(workspace?.name ?? "");
  const [selectedUsers, setSelectedUsers] = useState<string[] | null>(isEdit ? null : []);
  const [selectedAccounts, setSelectedAccounts] = useState<string[] | null>(isEdit ? null : []);
  const [accountMode, setAccountMode] = useState<"move" | "copy">("move");
  const [error, setError] = useState<string | null>(null);

  const { data: usersData } = useUsers();
  const users = usersData ?? [];
  const { data: accountsData } = useQuery({
    queryKey: ["accounts-for-workspaces"],
    queryFn: () => api.get("/accounts").then((r) => r.data.data as AccountRow[]),
  });
  const accounts = accountsData ?? [];

  const currentUserIds = users
    .filter((user) => workspace && user.tenantId === workspace.id)
    .map((user) => user.id);
  const currentAccountIds = accounts
    .filter((account) => workspace && account.tenantId === workspace.id)
    .map((account) => account.id);
  const selectedUserIds = selectedUsers ?? currentUserIds;
  const selectedAccountIds = selectedAccounts ?? currentAccountIds;

  const workspaceName = (tenantId: string | null) =>
    tenantId ? workspaces.find((row) => row.id === tenantId)?.name ?? "another workspace" : "Shared";

  const save = useMutation({
    mutationFn: async () => {
      const trimmed = name.trim();
      if (!trimmed) throw new Error("Workspace name is required.");
      let targetId = workspace?.id;
      if (targetId) {
        if (trimmed !== workspace?.name) {
          await api.patch(`/workspaces/${targetId}`, { name: trimmed });
        }
      } else {
        targetId = (await api.post("/workspaces", { name: trimmed })).data.data.id as string;
      }

      const addedUsers = selectedUserIds.filter((id) => !currentUserIds.includes(id));
      const removedUsers = isEdit ? currentUserIds.filter((id) => !selectedUserIds.includes(id)) : [];
      await Promise.all([
        ...addedUsers.map((id) => api.put(`/workspaces/${targetId}/users/${id}`, { workspaceId: targetId })),
        ...removedUsers.map((id) => api.put(`/workspaces/${targetId}/users/${id}`, { workspaceId: null })),
      ]);

      if (accountMode === "move") {
        const addedAccounts = selectedAccountIds.filter((id) => !currentAccountIds.includes(id));
        const removedAccounts = isEdit
          ? currentAccountIds.filter((id) => !selectedAccountIds.includes(id))
          : [];
        await Promise.all([
          ...addedAccounts.map((id) => api.put(`/workspaces/${targetId}/accounts/${id}`, {})),
          ...removedAccounts.map((id) =>
            api.put(`/workspaces/${targetId}/accounts/${id}`, { clear: true }),
          ),
        ]);
      } else {
        const copyAccounts = selectedAccountIds.filter((id) => !currentAccountIds.includes(id));
        await Promise.all(
          copyAccounts.map((id) => api.post(`/workspaces/${targetId}/accounts/${id}/copy`)),
        );
      }
      return { created: !isEdit };
    },
    onSuccess: ({ created }) => {
      toast.success(created ? "Workspace created" : "Workspace updated");
      onSaved();
      onClose();
    },
    onError: (err: any) => {
      const message = err?.response?.data?.error?.message ?? err?.message ?? "Could not save workspace";
      setError(message);
      toast.error(message);
    },
  });

  const changeAccountMode = (mode: "move" | "copy") => {
    setAccountMode(mode);
    setSelectedAccounts(mode === "copy" ? [] : isEdit ? null : []);
  };

  return (
    <ResponsiveDialog open onOpenChange={(open) => !open && !save.isPending && onClose()}>
      <ResponsiveDialogContent className="sm:max-w-lg">
        <ResponsiveDialogHeader>
          <ResponsiveDialogTitle>
            {isEdit ? "Edit workspace" : "New workspace"}
          </ResponsiveDialogTitle>
        </ResponsiveDialogHeader>

        <form
          id="workspace-form"
          onSubmit={(event) => {
            event.preventDefault();
            setError(null);
            save.mutate();
          }}
          className="flex min-h-0 min-w-0 flex-col"
        >
          <div className="min-h-0 flex-1 space-y-4 overflow-x-hidden overflow-y-auto px-4 pt-3 pb-4 sm:-mx-2 sm:px-2 sm:pt-0 sm:pb-0">
            <div className="grid gap-1.5">
              <Label htmlFor="workspace-name">Name</Label>
              <Input
                id="workspace-name"
                value={name}
                onChange={(event) => setName(event.target.value)}
                placeholder="Research & Development"
                disabled={save.isPending}
                required
              />
            </div>

            <div className="space-y-2">
              <div className="flex items-baseline justify-between gap-2">
                <Label>Put users in this workspace</Label>
                <span className="text-xs tabular-nums text-muted-foreground">
                  {selectedUserIds.length} selected
                </span>
              </div>
              <p className="text-xs leading-relaxed text-muted-foreground">
                Pick one or more users. They are assigned when you save.
              </p>
              {users.length === 0 ? (
                <p className="rounded-lg border border-dashed px-3 py-3 text-xs text-muted-foreground">
                  No users available.
                </p>
              ) : (
                <ul className="max-h-40 divide-y divide-border/60 overflow-y-auto rounded-lg border bg-background">
                  {users.map((user) => {
                    const checked = selectedUserIds.includes(user.id);
                    const where = user.tenantId === workspace?.id && isEdit
                      ? "this workspace"
                      : workspaceName(user.tenantId);
                    return (
                      <li key={user.id}>
                        <label className="flex cursor-pointer items-start gap-2.5 px-3 py-2 text-sm transition-colors hover:bg-muted/40">
                          <Checkbox
                            className="mt-0.5"
                            checked={checked}
                            onCheckedChange={(next) =>
                              setSelectedUsers(toggleSelected(selectedUserIds, user.id, next === true))
                            }
                            disabled={save.isPending}
                          />
                          <span className="min-w-0 flex-1">
                            <span className="block truncate font-medium">
                              {user.name || user.username || user.email}
                            </span>
                            <span className="block truncate text-xs text-muted-foreground">
                              {user.email} · {where}
                            </span>
                          </span>
                        </label>
                      </li>
                    );
                  })}
                </ul>
              )}
            </div>

            <div className="space-y-2">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <Label>Accounts</Label>
                <div
                  role="group"
                  aria-label="Account action"
                  className="inline-flex rounded-lg border border-border/70 bg-muted/40 p-0.5"
                >
                  <button
                    type="button"
                    aria-pressed={accountMode === "move"}
                    onClick={() => changeAccountMode("move")}
                    className={`rounded-md px-2.5 py-1 text-xs font-medium transition-colors ${
                      accountMode === "move" ? "bg-background text-foreground shadow-xs" : "text-muted-foreground hover:text-foreground"
                    }`}
                  >
                    Move
                  </button>
                  <button
                    type="button"
                    aria-pressed={accountMode === "copy"}
                    onClick={() => changeAccountMode("copy")}
                    className={`rounded-md px-2.5 py-1 text-xs font-medium transition-colors ${
                      accountMode === "copy" ? "bg-background text-foreground shadow-xs" : "text-muted-foreground hover:text-foreground"
                    }`}
                  >
                    Copy
                  </button>
                </div>
              </div>
              <p className="text-xs leading-relaxed text-muted-foreground">
                {accountMode === "move"
                  ? "Move selected accounts into this workspace. Unchecking a current account returns it to Shared."
                  : "Copy selected accounts into this workspace. The originals stay where they are."}
              </p>
              {accounts.length === 0 ? (
                <p className="rounded-lg border border-dashed px-3 py-3 text-xs text-muted-foreground">
                  No accounts available.
                </p>
              ) : (
                <ul className="max-h-40 divide-y divide-border/60 overflow-y-auto rounded-lg border bg-background">
                  {accounts.map((account) => {
                    const inWorkspace = Boolean(workspace && account.tenantId === workspace.id);
                    const disabled = save.isPending || (accountMode === "copy" && inWorkspace);
                    const checked = selectedAccountIds.includes(account.id) && !disabled;
                    return (
                      <li key={account.id}>
                        <label
                          className={`flex items-start gap-2.5 px-3 py-2 text-sm transition-colors ${
                            disabled ? "cursor-not-allowed opacity-55" : "cursor-pointer hover:bg-muted/40"
                          }`}
                        >
                          <Checkbox
                            className="mt-0.5"
                            checked={checked}
                            onCheckedChange={(next) =>
                              setSelectedAccounts(toggleSelected(selectedAccountIds, account.id, next === true))
                            }
                            disabled={disabled}
                          />
                          <span className="min-w-0 flex-1">
                            <span className="block truncate font-medium">
                              {account.nickname || account.provider}
                            </span>
                            <span className="block truncate text-xs text-muted-foreground">
                              {account.provider} · {workspaceName(account.tenantId)}
                            </span>
                          </span>
                        </label>
                      </li>
                    );
                  })}
                </ul>
              )}
            </div>

            {error ? (
              <p role="alert" className="text-xs text-destructive">
                {error}
              </p>
            ) : null}
          </div>
        </form>

        <ResponsiveDialogFooter>
          <Button type="button" variant="outline" onClick={onClose} disabled={save.isPending}>
            Cancel
          </Button>
          <Button type="submit" form="workspace-form" disabled={save.isPending || !name.trim()}>
            {save.isPending ? "Saving..." : isEdit ? "Save changes" : "Create workspace"}
          </Button>
        </ResponsiveDialogFooter>
      </ResponsiveDialogContent>
    </ResponsiveDialog>
  );
}
