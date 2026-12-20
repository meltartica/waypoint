import { useState } from "react"
import { useBulkCreateAccounts } from "@/hooks/useApi"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Textarea } from "@/components/ui/textarea"
import {
  ResponsiveDialog,
  ResponsiveDialogContent,
  ResponsiveDialogDescription,
  ResponsiveDialogFooter,
  ResponsiveDialogHeader,
  ResponsiveDialogTitle,
} from "@/components/ui/responsive-dialog"
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs"
import { Layers } from "lucide-react"
import { toast } from "@/lib/notify"
import { providerLabels } from "@/pages/Providers"

interface BulkAddAccountsDialogProps {
  provider: string
}

export function BulkAddAccountsDialog({ provider }: BulkAddAccountsDialogProps) {
  const [open, setOpen] = useState(false)
  const [mode, setMode] = useState<"template" | "list">("template")
  const [count, setCount] = useState("5")
  const [nicknamePrefix, setNicknamePrefix] = useState("Account")
  const [apiKey, setApiKey] = useState("")
  const [listText, setListText] = useState("")

  const bulkCreate = useBulkCreateAccounts()
  const label = providerLabels[provider.replace(/_/g, "-")] ?? provider

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault()

    const accounts = listText
      .split("\n")
      .map((line) => line.trim())
      .filter(Boolean)
      .map((line) => {
        const [nickname, key] = line.split(/[|\t]/).map((s) => s.trim())
        return { provider, nickname: nickname || "Account", apiKey: key || undefined }
      })

    if (mode === "list" && accounts.length === 0) {
      toast.error("Enter at least one account (one per line)")
      return
    }

    const payload =
      mode === "template"
        ? {
            mode: "template" as const,
            provider,
            count: parseInt(count) || 1,
            nicknamePrefix: nicknamePrefix.trim() || "Account",
            apiKey: apiKey || undefined,
          }
        : {
            mode: "list" as const,
            accounts,
          }

    bulkCreate.mutate(payload, {
      onSuccess: (data) => {
        if (data?.success === false) {
          toast.error(data?.error?.message ?? "Failed to create accounts")
        } else {
          const n = data?.data?.length ?? 0
          toast.success(`Created ${n} account${n === 1 ? "" : "s"}`)
          setOpen(false)
          setCount("5")
          setNicknamePrefix("Account")
          setApiKey("")
          setListText("")
        }
      },
      onError: (err: any) => {
        toast.error(err.response?.data?.error?.message ?? err.message)
      },
    })
  }

  return (
    <ResponsiveDialog open={open} onOpenChange={setOpen}>
      {/*
        `ResponsiveDialog` is controlled - it has no Trigger of its own, because the same
        component renders a drawer on a phone and a dialog on a desktop - so the button
        opens it through state.
      */}
      <Button variant="outline" onClick={() => setOpen(true)}>
        <Layers size={16} className="mr-2" />Bulk Add
      </Button>
      <ResponsiveDialogContent className="sm:max-w-lg">
        <ResponsiveDialogHeader>
          <ResponsiveDialogTitle>Bulk Add {label} Accounts</ResponsiveDialogTitle>
          <ResponsiveDialogDescription>
            Add many accounts at once. Each account is a separate quota bucket; requests rotate across them round-robin.
          </ResponsiveDialogDescription>
        </ResponsiveDialogHeader>
        <form
          id="bulk-add-accounts-form"
          onSubmit={handleSubmit}
          className="min-h-0 flex-1 space-y-4 overflow-x-hidden overflow-y-auto px-4 pt-3 pb-4 sm:-mx-2 sm:px-2 sm:pt-0 sm:pb-0"
        >
          <Tabs value={mode} onValueChange={(v) => setMode(v as "template" | "list")}>
            <TabsList className="grid w-full grid-cols-2">
              <TabsTrigger value="template">Template</TabsTrigger>
              <TabsTrigger value="list">List</TabsTrigger>
            </TabsList>
          </Tabs>

          {mode === "template" && (
            <>
              <div className="grid grid-cols-2 gap-4">
                <div className="space-y-2">
                  <label className="text-sm font-medium">Count</label>
                  <Input
                    type="number"
                    min={1}
                    max={500}
                    value={count}
                    onChange={(e) => setCount(e.target.value)}
                    required
                  />
                </div>
                <div className="space-y-2">
                  <label className="text-sm font-medium">Nickname Prefix</label>
                  <Input
                    value={nicknamePrefix}
                    onChange={(e) => setNicknamePrefix(e.target.value)}
                    placeholder="Account"
                  />
                </div>
              </div>
              <div className="space-y-2">
                <label className="text-sm font-medium">API Key</label>
                <Input
                  type="password"
                  value={apiKey}
                  onChange={(e) => setApiKey(e.target.value)}
                  placeholder="sk-... (shared across all accounts)"
                />
              </div>
            </>
          )}

          {mode === "list" && (
            <div className="space-y-2">
              <label className="text-sm font-medium">Accounts</label>
              <Textarea
                value={listText}
                onChange={(e) => setListText(e.target.value)}
                placeholder={"nickname1|sk-...\nnickname2|sk-...\nsk-... (key only)"}
                rows={8}
                className="font-mono text-xs"
              />
            </div>
          )}
        </form>
        <ResponsiveDialogFooter>
          <Button
            type="submit"
            form="bulk-add-accounts-form"
            className="w-full"
            disabled={bulkCreate.isPending}
          >
            {bulkCreate.isPending ? "Creating..." : "Create Accounts"}
          </Button>
        </ResponsiveDialogFooter>
      </ResponsiveDialogContent>
    </ResponsiveDialog>
  )
}
