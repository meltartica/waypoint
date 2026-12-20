/**
 * Register or edit one MCP server.
 *
 * One dialog, two modes, because the fields and the validation are identical: the
 * only difference is whether the payload is a POST or a PATCH. `server === null`
 * means create.
 *
 * Arguments and environment variables are REPEATED ROWS, not a space-separated
 * string and a `KEY=value` textarea. The old fields made the operator learn two
 * mini-languages to configure one server, and both failed silently: a stray space
 * inside a path became two arguments, and a line without `=` became nothing. A
 * row can only be wrong in a way the field shows.
 *
 * Two labels here are deliberately not the stored values:
 *
 *  - Local / Remote, not stdio / http. Those are the WIRE PROTOCOLS, and asking an
 *    operator to know MCP transport names to register a server asks them the wrong
 *    question. The database keeps `stdio`/`http`.
 *  - "Let models call this server", which reads as a permission because it is one:
 *    for a local server it means a model's decision spawns a process with this
 *    API's privileges.
 */
import { useEffect, useRef, useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { EyeIcon, EyeOffIcon, Loader2Icon, PlusIcon } from "lucide-react";
import api from "@/lib/api";
import { toast } from "@/lib/notify";
import { MCP_SERVERS_KEY, type McpServer } from "@/lib/mcp";
import {
  authPatchFor,
  authFormFromServer,
  AuthFields,
  EMPTY_AUTH,
  type AuthFormState,
} from "@/components/mcp-auth-fields";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { ScrollArea } from "@/components/ui/scroll-area";
import { Switch } from "@/components/ui/switch";
import {
  ResponsiveDialog,
  ResponsiveDialogContent,
  ResponsiveDialogFooter,
  ResponsiveDialogHeader,
  ResponsiveDialogTitle,
} from "@/components/ui/responsive-dialog";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";

/** One argument row. `id` exists for React keys, not for the payload. */
interface ArgRow {
  id: number;
  value: string;
}

/** One environment variable. `reveal` is UI only and never leaves the dialog. */
interface EnvRow {
  id: number;
  name: string;
  value: string;
  reveal: boolean;
}

interface FormState {
  name: string;
  slug: string;
  transport: "stdio" | "http";
  command: string;
  args: ArgRow[];
  env: EnvRow[];
  url: string;
  invocable: boolean;
  /** Credentials for a remote server; `touched` decides whether they are sent. */
  auth: AuthFormState;
}

const EMPTY: FormState = {
  name: "",
  slug: "",
  transport: "stdio",
  command: "",
  args: [],
  env: [],
  url: "",
  invocable: false,
  auth: EMPTY_AUTH,
};

/**
 * A row id generator.
 *
 * Module-scoped on purpose: it only has to be unique within a rendered list, and a
 * counter that never resets cannot collide when a row is removed and another added
 * in the same session, which index keys can.
 */
let rowSeq = 0;
const nextId = () => ++rowSeq;

function fromServer(server: McpServer): FormState {
  const args = Array.isArray(server.args) ? server.args : [];
  const env =
    server.env && typeof server.env === "object" ? Object.entries(server.env) : [];
  return {
    name: server.name,
    slug: server.slug,
    transport: server.transport,
    command: server.command ?? "",
    args: args.map((value) => ({ id: nextId(), value })),
    env: env.map(([name, value]) => ({
      id: nextId(),
      name,
      value: String(value),
      reveal: false,
    })),
    url: server.url ?? "",
    invocable: server.invocable,
    auth: authFormFromServer(server),
  };
}

/**
 * A small "+ Add ..." action that reads as text, like the row it appends to.
 *
 * A full-width button here would be the loudest thing in the dialog, and the
 * action it performs is the least consequential one in it.
 */
function AddRow({ label, onClick }: { label: string; onClick: () => void }) {
  return (
    <Button
      type="button"
      variant="ghost"
      size="sm"
      onClick={onClick}
      className="w-fit px-0 text-muted-foreground hover:bg-transparent hover:text-foreground"
    >
      <PlusIcon className="size-3.5" />
      {label}
    </Button>
  );
}

export function McpServerDialog({
  open,
  onOpenChange,
  server,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** null means "register a new one". */
  server: McpServer | null;
}) {
  const qc = useQueryClient();
  const [form, setForm] = useState<FormState>(EMPTY);
  const set = (patch: Partial<FormState>) => setForm((prev) => ({ ...prev, ...patch }));

  /*
   * Seed the form on open, keyed by identity rather than by object.
   *
   * `server` is replaced whenever the list refetches (the status sweep re-reads it
   * every few seconds), so depending on the object would reset the form mid-edit.
   * Depending on `open` and the id means the seed happens exactly when the dialog
   * opens, or when it is reopened for a different row.
   */
  const serverId = server?.id ?? null;
  useEffect(() => {
    if (!open) return;
    setForm(server ? fromServer(server) : EMPTY);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- see above
  }, [open, serverId]);

  const save = useMutation({
    mutationFn: (payload: Record<string, unknown>) =>
      (server ? api.patch(`/mcp/${server.id}`, payload) : api.post("/mcp", payload)).then(
        (r) => r.data,
      ),
    onSuccess: (data: any) => {
      qc.invalidateQueries({ queryKey: MCP_SERVERS_KEY });
      /*
       * OAuth has to be started AFTER the row exists: the flow writes its token onto
       * a server id, and a form that is not saved yet has none. So the save is the
       * first half of "sign in", and the browser leaves for the provider in the
       * second - which is why this does not close the dialog on the way.
       */
      const savedId = server?.id ?? data?.data?.id;
      if (form.transport === "http" && form.auth.mode === "oauth" && savedId) {
        startOAuth.mutate(savedId);
        return;
      }
      toast.success(server ? "MCP server updated" : "MCP server registered");
      onOpenChange(false);
    },
    onError: (err: any) => toast.error(err?.response?.data?.error?.message ?? err?.message),
  });

  /*
   * Begin the provider sign-in. Same-tab navigation, not a popup: the callback
   * redirects back into `/mcp`, and a popup would leave this tab holding a
   * form that no longer matches the server.
   */
  const startOAuth = useMutation({
    mutationFn: (id: string) =>
      api.post(`/mcp/${id}/oauth/start`).then((r) => r.data?.data?.url as string),
    onSuccess: (url) => {
      if (url) window.location.href = url;
    },
    onError: (err: any) => toast.error(err?.response?.data?.error?.message ?? err?.message),
  });

  const addArg = () => set({ args: [...form.args, { id: nextId(), value: "" }] });
  const setArg = (id: number, value: string) =>
    set({ args: form.args.map((a) => (a.id === id ? { ...a, value } : a)) });
  const dropArg = (id: number) => set({ args: form.args.filter((a) => a.id !== id) });

  const addEnv = () =>
    set({ env: [...form.env, { id: nextId(), name: "", value: "", reveal: false }] });
  const setEnv = (id: number, patch: Partial<EnvRow>) =>
    set({ env: form.env.map((e) => (e.id === id ? { ...e, ...patch } : e)) });
  const dropEnv = (id: number) => set({ env: form.env.filter((e) => e.id !== id) });

  const submit = () => {
    if (!form.name.trim() || !form.slug.trim()) return toast.error("Name and slug are required");
    if (form.transport === "stdio" && !form.command.trim())
      return toast.error("A local server needs a command");
    if (form.transport === "http" && !form.url.trim())
      return toast.error("A remote server needs a URL");

    /*
     * Blank rows are dropped rather than sent: an empty argument would become an
     * empty argv entry, and a nameless variable would be rejected by the API.
     * Neither is something the operator asked for - it is a row they added and
     * then decided against.
     */
    const args = form.args.map((a) => a.value.trim()).filter((v) => v.length > 0);
    const envEntries = form.env
      .map((e) => [e.name.trim(), e.value] as const)
      .filter(([name]) => name.length > 0);

    const auth = authPatchFor(form.auth, server);
    if (!auth.ok) return toast.error(auth.error);
    /*
     * A local server never carries credentials, so switching to Local clears any
     * stored ones rather than leaving a token in a column nothing reads.
     */
    const authPatch = form.transport === "http" ? auth.patch : server?.authInfo ? { auth: null } : {};

    save.mutate({
      name: form.name.trim(),
      slug: form.slug.trim(),
      transport: form.transport,
      invocable: form.invocable,
      ...authPatch,
      ...(form.transport === "stdio"
        ? {
            command: form.command.trim(),
            args,
            ...(envEntries.length ? { env: Object.fromEntries(envEntries) } : {}),
          }
        : { url: form.url.trim() }),
    });
  };

  return (
    /*
     * A drawer on a phone, a dialog on a desktop. This form is the longest surface in
     * the console (arguments, environment rows, credentials), so on a phone it opens
     * near-full and scrolls its own body while the footer stays reachable - which is
     * the whole reason the responsive shell exists. The drawer sizes to its content so a
     * short form does not leave empty space above the footer.
     */
    <ResponsiveDialog open={open} onOpenChange={onOpenChange}>
      <ResponsiveDialogContent className="sm:max-w-md">
        <ResponsiveDialogHeader>
          <ResponsiveDialogTitle>
            {server ? `Settings for ${server.name}` : "Connect an MCP server"}
          </ResponsiveDialogTitle>
        </ResponsiveDialogHeader>

        {/*
          The body is a ScrollArea inside a definite `1fr` grid track. `sm:px-0` because
          the dialog branch already pads its content, while the drawer branch has no
          padding of its own; the symmetric `-mx-1`/`px-1` gives inputs a focus-ring
          gutter without adding visible space to one side.
        */}
        <div className="grid min-h-0 flex-1 grid-rows-[minmax(0,1fr)] px-4 pt-3 pb-4 sm:px-0 sm:pt-0 sm:pb-0">
          <ScrollArea className="-ms-1 -me-2.5 min-h-0" viewportClassName="ps-1 pe-2.5">
            <div className="grid gap-3">
            <div className="grid grid-cols-2 gap-3">
              <div className="grid gap-1.5">
                <Label htmlFor="mcp-name">Name</Label>
                <Input
                  id="mcp-name"
                  value={form.name}
                  onChange={(e) => set({ name: e.target.value })}
                  placeholder="Filesystem"
                />
              </div>
              <div className="grid gap-1.5">
                <Label htmlFor="mcp-slug">Slug</Label>
                <Input
                  id="mcp-slug"
                  value={form.slug}
                  onChange={(e) => set({ slug: e.target.value.toLowerCase() })}
                  placeholder="filesystem"
                  className="font-mono"
                />
              </div>
            </div>

            {/* Type and its one connection field share a row: the type decides which
                field is shown, so separating them would hide the link. */}
            <div className="grid grid-cols-[auto_minmax(0,1fr)] gap-2">
              <div className="grid gap-1.5">
                <Label>Type</Label>
                <Select
                  items={[
                    { value: "stdio", label: "Local" },
                    { value: "http", label: "Remote" },
                  ]}
                  value={form.transport}
                  onValueChange={(v) => v && set({ transport: v as "stdio" | "http" })}
                >
                  <SelectTrigger>
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="stdio">Local</SelectItem>
                    <SelectItem value="http">Remote</SelectItem>
                  </SelectContent>
                </Select>
              </div>

              {form.transport === "stdio" ? (
                <div className="grid gap-1.5">
                  <Label htmlFor="mcp-command">Command</Label>
                  <Input
                    id="mcp-command"
                    value={form.command}
                    onChange={(e) => set({ command: e.target.value })}
                    placeholder="bunx"
                    className="font-mono"
                  />
                </div>
              ) : (
                <div className="grid gap-1.5">
                  <Label htmlFor="mcp-url">URL</Label>
                  <Input
                    id="mcp-url"
                    value={form.url}
                    onChange={(e) => set({ url: e.target.value })}
                    placeholder="https://example.com/mcp"
                    className="font-mono"
                  />
                </div>
              )}
            </div>

            {form.transport === "stdio" ? (
              <>
                <div className="grid gap-2">
                  <Label>Arguments</Label>
                  {form.args.map((row) => (
                    <div key={row.id} className="flex items-center gap-2">
                      <Input
                        value={row.value}
                        onChange={(e) => setArg(row.id, e.target.value)}
                        placeholder="-y"
                        aria-label="Argument"
                        className="font-mono text-xs"
                      />
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        onClick={() => dropArg(row.id)}
                        className="shrink-0 text-muted-foreground"
                      >
                        Remove
                      </Button>
                    </div>
                  ))}
                  <AddRow label="Add argument" onClick={addArg} />
                </div>

                <div className="grid gap-2">
                  <Label>Environment variables</Label>
                  {form.env.map((row) => (
                    <div key={row.id} className="flex items-center gap-2">
                      <Input
                        value={row.name}
                        onChange={(e) => setEnv(row.id, { name: e.target.value })}
                        placeholder="Name"
                        aria-label="Variable name"
                        className="w-2/5 font-mono text-xs"
                      />
                      <Input
                        value={row.value}
                        onChange={(e) => setEnv(row.id, { value: e.target.value })}
                        /* Masked until revealed: these are usually credentials, and a
                           dialog left open on a shared screen is the usual leak. */
                        type={row.reveal ? "text" : "password"}
                        placeholder="Value"
                        aria-label="Variable value"
                        className="flex-1 font-mono text-xs"
                      />
                      <Button
                        type="button"
                        variant="ghost"
                        size="icon-xs"
                        onClick={() => setEnv(row.id, { reveal: !row.reveal })}
                        aria-label={row.reveal ? "Hide value" : "Show value"}
                        title={row.reveal ? "Hide value" : "Show value"}
                      >
                        {row.reveal ? (
                          <EyeOffIcon className="size-3.5" />
                        ) : (
                          <EyeIcon className="size-3.5" />
                        )}
                      </Button>
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        onClick={() => dropEnv(row.id)}
                        className="shrink-0 text-muted-foreground"
                      >
                        Remove
                      </Button>
                    </div>
                  ))}
                  <AddRow label="Add variable" onClick={addEnv} />
                </div>
              </>
            ) : (
              <AuthFields
                form={form.auth}
                stored={server}
                onChange={(patch) => set({ auth: { ...form.auth, ...patch } })}
                oauth={{
                  label: server
                    ? server.authInfo?.mode === "oauth"
                      ? "Reconnect"
                      : "Sign in"
                    : "Save and sign in",
                  busy: startOAuth.isPending || save.isPending,
                  onClick: () => (server ? startOAuth.mutate(server.id) : submit()),
                }}
              />
            )}

            {/* The one irreversible switch in this dialog, so the consequence is
                written out rather than left to the label. */}
            <div className="flex items-start justify-between gap-4 rounded-lg border p-3">
              <div className="space-y-0.5">
                <Label htmlFor="mcp-invocable">Let models call this server</Label>
                <p className="text-xs text-muted-foreground">
                  {form.transport === "stdio"
                    ? "A model's choice runs this command with the API's privileges."
                    : "A model's choice sends requests from this API to that URL."}
                </p>
              </div>
              <Switch
                id="mcp-invocable"
                checked={form.invocable}
                onCheckedChange={(invocable) => set({ invocable })}
              />
            </div>
          </div>
          </ScrollArea>
        </div>

        <ResponsiveDialogFooter>
          <Button variant="outline" onClick={() => onOpenChange(false)}>
            Cancel
          </Button>
          <Button onClick={submit} disabled={save.isPending}>
            {save.isPending && <Loader2Icon className="size-4 animate-spin" />}
            {server ? "Save changes" : "Connect"}
          </Button>
        </ResponsiveDialogFooter>
      </ResponsiveDialogContent>
    </ResponsiveDialog>
  );
}
