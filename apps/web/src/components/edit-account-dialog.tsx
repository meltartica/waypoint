import { useState } from "react"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "@/components/ui/dialog"
import { Settings2 } from "lucide-react"
import api from "@/lib/api"
import { toast } from "sonner"

interface EditAccountDialogProps {
  account: {
    id: string
    provider: string
    email?: string
    apiKeyMasked?: string
    nickname?: string
    priority?: number
  }
  trigger?: React.ReactNode
}

export function EditAccountDialog({ account, trigger }: EditAccountDialogProps) {
  const [open, setOpen] = useState(false)
  const [nickname, setNickname] = useState(account.nickname ?? "")
  const [priority, setPriority] = useState(String(account.priority ?? 1))
  const [apiKey, setApiKey] = useState("")
  const [isSaving, setIsSaving] = useState(false)

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault()
    if (!nickname.trim()) {
      toast.error("Nickname is required")
      return
    }
    setIsSaving(true)

    try {
      const { data } = await api.patch(`/accounts/${account.id}`, {
        nickname,
        priority: parseInt(priority) || 1,
        apiKey: apiKey || undefined,
      })

      if (data.success) {
        toast.success("Account updated")
        setOpen(false)
        window.location.reload()
      } else {
        toast.error(data.error?.message ?? "Failed to save")
      }
    } catch (err: any) {
      toast.error(err.response?.data?.error?.message ?? err.message)
    } finally {
      setIsSaving(false)
    }
  }

  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogTrigger asChild>
        {trigger || (
          <Button variant="ghost" size="icon" className="h-8 w-8">
            <Settings2 size={14} />
          </Button>
        )}
      </DialogTrigger>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Edit Account</DialogTitle>
          <DialogDescription>
            Update settings for this account.
          </DialogDescription>
        </DialogHeader>
        <form onSubmit={handleSave} className="space-y-4">
          <div className="space-y-2">
            <label className="text-sm font-medium">Nickname</label>
            <Input
              value={nickname}
              onChange={(e) => setNickname(e.target.value)}
              placeholder="e.g., My Work Key, Personal Account"
            />
          </div>

          <div className="space-y-2">
            <label className="text-sm font-medium">Priority</label>
            <Input
              type="number"
              min={1}
              max={100}
              value={priority}
              onChange={(e) => setPriority(e.target.value)}
              placeholder="1"
            />
            <p className="text-xs text-muted-foreground">
              1 = most important, higher numbers = lower priority.
            </p>
          </div>

          <div className="space-y-2">
            <label className="text-sm font-medium">Current API Key</label>
            <Input
              value={account.apiKeyMasked ?? "••••••••"}
              disabled
              className="font-mono text-sm"
            />
          </div>

          <div className="space-y-2">
            <label className="text-sm font-medium">New API Key <span className="text-muted-foreground">(optional)</span></label>
            <Input
              type="password"
              value={apiKey}
              onChange={(e) => setApiKey(e.target.value)}
              placeholder="Leave blank to keep current key"
            />
          </div>

          <Button type="submit" className="w-full" disabled={isSaving}>
            {isSaving ? "Saving..." : "Save Changes"}
          </Button>
        </form>
      </DialogContent>
    </Dialog>
  )
}
