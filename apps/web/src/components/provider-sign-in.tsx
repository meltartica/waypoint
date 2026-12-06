/**
 * "Sign in with your account": the button, the code, and the polling.
 *
 * A provider key and a provider ACCOUNT are different credentials: an account is what a
 * subscription is spent through, and signing in with one has to happen in a browser, on the
 * provider's site, with the operator's own password. This renders the two steps the device grant
 * needs - a URL to open and a code to type - and polls until the provider says yes.
 *
 * It is a component rather than inline markup in the Add Account dialog for one reason: the poll
 * is a timer that must die with the dialog. A hook that keeps polling after the dialog closes is
 * how a sign-in completes into an account nobody asked for.
 */
import { useEffect, useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Check, ExternalLink, LogIn } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Spinner } from "@/components/ui/spinner";
import api from "@/lib/api";
import { toast } from "@/lib/notify";

interface AccountFlow {
  provider: string;
  label: string;
  flow: "device";
}

interface DeviceGrant {
  deviceCode: string;
  userCode: string;
  verificationUri: string;
  verificationUriComplete: string | null;
  intervalSeconds: number;
  expiresInSeconds: number;
}

/** Which providers this deployment can sign into, and what to call the button. */
export function useAccountFlows() {
  return useQuery({
    queryKey: ["oauth", "account-flows"],
    queryFn: () => api.get("/oauth/account-flows").then((r) => (r.data.data ?? []) as AccountFlow[]),
    // Static per deployment: it is configuration, not state.
    staleTime: Infinity,
  });
}

export function ProviderSignIn({ provider, onSignedIn }: { provider: string; onSignedIn?: () => void }) {
  const flows = useAccountFlows();
  const flow = (flows.data ?? []).find((entry) => entry.provider === provider);
  const qc = useQueryClient();
  const [grant, setGrant] = useState<DeviceGrant | null>(null);
  const [status, setStatus] = useState<"idle" | "waiting" | "done">("idle");
  /** The poll's own timer, cleared on unmount and on any terminal answer. */
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const start = useMutation({
    mutationFn: () =>
      api.post(`/oauth/${provider}/account/start`, {}).then((r) => r.data.data as DeviceGrant),
    onSuccess: (data) => {
      setGrant(data);
      setStatus("waiting");
    },
    onError: (err: any) =>
      toast.error(err.response?.data?.error?.message ?? "The sign-in could not start."),
  });

  /*
   * Poll at the interval the provider gave (never faster: `slow_down` is what impatience earns).
   * `pending` is the normal answer; anything terminal stops the timer.
   */
  useEffect(() => {
    if (!grant || status !== "waiting") return;
    let cancelled = false;

    const tick = async () => {
      try {
        const { data } = await api.post(`/oauth/${provider}/account/poll`, { deviceCode: grant.deviceCode });
        if (cancelled) return;
        if (data?.data?.status === "complete") {
          setStatus("done");
          void qc.invalidateQueries({ queryKey: ["accounts"] });
          toast.success("Account added");
          onSignedIn?.();
          return;
        }
      } catch (err: any) {
        if (cancelled) return;
        // A refusal is terminal; a network blip is not, so only a real error stops the loop.
        if (err?.response?.status === 400) {
          setStatus("idle");
          toast.error(err.response?.data?.error?.message ?? "The sign-in was refused.");
          return;
        }
      }
      timer.current = setTimeout(tick, grant.intervalSeconds * 1000);
    };

    timer.current = setTimeout(tick, grant.intervalSeconds * 1000);
    return () => {
      cancelled = true;
      if (timer.current) clearTimeout(timer.current);
    };
  }, [grant, status, provider, qc, onSignedIn]);

  // No flow configured for this provider: render nothing rather than a button that cannot work.
  if (!flow) return null;

  if (status === "done") {
    return (
      <div className="flex items-center gap-2 rounded-lg border border-border bg-muted/40 px-3 py-2 text-xs">
        <Check className="size-3.5 text-emerald-500" />
        Signed in. The account is in the list.
      </div>
    );
  }

  if (grant) {
    return (
      <div className="space-y-2 rounded-lg border border-border bg-muted/40 p-3">
        <p className="text-xs text-muted-foreground">
          Open the page and enter this code. This dialog finishes on its own.
        </p>
        <div className="flex flex-wrap items-center gap-2">
          <code className="rounded-md bg-background px-2 py-1 font-mono text-sm tracking-wider">
            {grant.userCode}
          </code>
          <Button
            size="sm"
            variant="outline"
            onClick={() => window.open(grant.verificationUriComplete ?? grant.verificationUri, "_blank", "noopener")}
          >
            <ExternalLink className="size-3.5" />
            Open
          </Button>
          <span className="flex items-center gap-1.5 text-xs text-muted-foreground">
            <Spinner className="size-3" /> Waiting
          </span>
        </div>
      </div>
    );
  }

  return (
    <Button
      type="button"
      variant="outline"
      className="w-full"
      disabled={start.isPending}
      onClick={() => start.mutate()}
    >
      {start.isPending ? <Spinner className="size-4" /> : <LogIn className="size-4" />}
      Sign in with {flow.label.replace(/ account$/i, "")} account
    </Button>
  );
}
