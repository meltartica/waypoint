/**
 * Workspaces: named pools of provider accounts.
 *
 * A Section with one row per workspace and a single responsive sheet for the writes:
 * create or rename, assign a user, and move an account between workspaces and the
 * shared pool. An account with no workspace is shared - the one fact that makes the
 * feature safe to switch on.
 */
import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Building2, Pencil, Trash2 } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { ListSkeleton } from "@/components/loading-skeletons";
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
  const [userId, setUserId] = useState("");
  const [userWorkspace, setUserWorkspace] = useState("");
  const [accountId, setAccountId] = useState("");
  const [accountWorkspace, setAccountWorkspace] = useState("shared");

  const { data: users } = useUsers();
  const { data: accounts } = useQuery({
    queryKey: ["accounts-for-workspaces"],
    queryFn: () => api.get("/accounts").then((r) => r.data.data as AccountRow[]),
  });

  const done = (message: string) => {
    toast.success(message);
    onSaved();
  };
  const fail = (err: any) => toast.error(err?.response?.data?.error?.message ?? err?.message);

  const create = useMutation({
    mutationFn: () => api.post("/workspaces", { name: name.trim() }).then((r) => r.data),
    onSuccess: () => {
      setName("");
      done("Workspace created");
    },
    onError: fail,
  });

  const update = useMutation({
    mutationFn: () =>
      api.patch(`/workspaces/${workspace?.id}`, { name: name.trim() }).then((r) => r.data),
    onSuccess: () => {
      done("Workspace renamed");
      onClose();
    },
    onError: fail,
  });

  const assignUser = useMutation({
    mutationFn: () =>
      api
        .put(`/workspaces/${userWorkspace}/users/${userId}`, { workspaceId: userWorkspace })
        .then((r) => r.data),
    onSuccess: () => {
      setUserId("");
      done("User assigned");
    },
    onError: fail,
  });

  const assignAccount = useMutation({
    mutationFn: () => {
      const destination = accountWorkspace === "shared" ? "" : accountWorkspace;
      return api
        .put(`/workspaces/${destination || "shared"}/accounts/${accountId}`, {
          clear: destination === "",
        })
        .then((r) => r.data);
    },
    onSuccess: () => {
      setAccountId("");
      done("Account pool updated");
    },
    onError: fail,
  });

  const workspaceItems = workspaces.map((w) => ({ value: w.id, label: w.name }));
  const targetItems = [{ value: "shared", label: "Shared pool" }, ...workspaceItems];
  const trimmed = name.trim();
  const saving = create.isPending || update.isPending;

  return (
    <ResponsiveDialog open onOpenChange={(open) => !open && onClose()}>
      <ResponsiveDialogContent className="sm:max-w-lg">
        <ResponsiveDialogHeader>
          <ResponsiveDialogTitle>
            {isEdit ? "Edit workspace" : "New workspace"}
          </ResponsiveDialogTitle>
        </ResponsiveDialogHeader>

        {/* The body pads for the drawer and not for the dialog, which already does. */}
        <div className="min-h-0 flex-1 space-y-4 overflow-y-auto px-4 pt-3 pb-4 sm:px-0 sm:pt-0 sm:pb-0">
          <div className="grid gap-1.5">
            <Label htmlFor="workspace-name">Name</Label>
            <Input
              id="workspace-name"
              value={name}
              placeholder="Research & Development"
              onChange={(e) => setName(e.target.value)}
            />
          </div>

          <div className="grid gap-1.5">
            <Label>Put a user in a workspace</Label>
            <div className="flex flex-col gap-2 sm:flex-row">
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
              <Select
                items={workspaceItems}
                value={userWorkspace}
                onValueChange={(v) => setUserWorkspace(v ?? "")}
              >
                <SelectTrigger className="min-w-0 flex-1 sm:w-40">
                  <SelectValue placeholder="Workspace" />
                </SelectTrigger>
                <SelectContent>
                  {workspaces.map((w) => (
                    <SelectItem key={w.id} value={w.id}>
                      {w.name}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
              <Button
                size="sm"
                variant="outline"
                className="sm:shrink-0"
                disabled={!userId || !userWorkspace || assignUser.isPending}
                onClick={() => assignUser.mutate()}
              >
                Assign
              </Button>
            </div>
          </div>

          <div className="grid gap-1.5">
            <Label>Move an account</Label>
            <div className="flex flex-col gap-2 sm:flex-row">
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
                      {a.tenantId ? " - in a workspace" : " - shared"}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
              <Select
                items={targetItems}
                value={accountWorkspace}
                onValueChange={(v) => setAccountWorkspace(v ?? "shared")}
              >
                <SelectTrigger className="min-w-0 flex-1 sm:w-40">
                  <SelectValue placeholder="Shared pool" />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="shared">Shared pool</SelectItem>
                  {workspaces.map((w) => (
                    <SelectItem key={w.id} value={w.id}>
                      {w.name}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
              <Button
                size="sm"
                variant="outline"
                className="sm:shrink-0"
                disabled={!accountId || !accountWorkspace || assignAccount.isPending}
                onClick={() => assignAccount.mutate()}
              >
                Move
              </Button>
            </div>
          </div>
        </div>

        <ResponsiveDialogFooter>
          <Button variant="outline" onClick={onClose}>
            Cancel
          </Button>
          {isEdit ? (
            <Button
              onClick={() => update.mutate()}
              disabled={saving || !trimmed || trimmed === workspace?.name}
            >
              Save changes
            </Button>
          ) : (
            <Button onClick={() => create.mutate()} disabled={saving || !trimmed}>
              Create workspace
            </Button>
          )}
        </ResponsiveDialogFooter>
      </ResponsiveDialogContent>
    </ResponsiveDialog>
  );
}
