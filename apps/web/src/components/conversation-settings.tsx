import { useEffect, useState } from "react"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import {
  ResponsiveDialog,
  ResponsiveDialogContent,
  ResponsiveDialogDescription,
  ResponsiveDialogFooter,
  ResponsiveDialogHeader,
  ResponsiveDialogTitle,
} from "@/components/ui/responsive-dialog"
import { useUpdateConversation, type ConversationDetail } from "@/hooks/useConversations"

/**
 * Per-conversation generation settings.
 *
 * Scoped to ONE conversation rather than to the account: instructions that
 * shape a coding thread are wrong for a translation thread, so making them
 * global would mean clearing them constantly. (Account-wide instructions live on
 * the Personalization page instead, and are a different setting with a different
 * lifetime.) The defaults stay in the client, so an unset field here means "use
 * whatever the app normally does" rather than pinning a value that would then
 * freeze if the app's default changed.
 *
 * Settings need somewhere to live, so saving on a conversation that does not
 * exist yet creates one. That is the one case where visiting a settings dialog
 * writes a row — and it is an explicit save, not a passive page view.
 */
export function ConversationSettings({
  open,
  onOpenChange,
  conversationId,
  conversation,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  conversationId: string | null
  conversation: ConversationDetail | null
}) {
  const update = useUpdateConversation()
  const [systemPrompt, setSystemPrompt] = useState("")
  const [temperature, setTemperature] = useState("")
  const [maxTokens, setMaxTokens] = useState("")

  /*
   * Re-seed the form each time it opens, from the loaded conversation.
   *
   * Keyed on `open` as well as the values: without `open` the fields would keep
   * whatever was typed and cancelled last time, and without the values they would
   * not pick up a change made elsewhere.
   */
  useEffect(() => {
    if (!open) return
    setSystemPrompt(conversation?.systemPrompt ?? "")
    setTemperature(conversation?.temperature != null ? String(conversation.temperature) : "")
    setMaxTokens(conversation?.maxTokens != null ? String(conversation.maxTokens) : "")
  }, [open, conversation?.id, conversation?.systemPrompt, conversation?.temperature, conversation?.maxTokens])

  const save = () => {
    if (!conversationId) return

    // Empty input means CLEAR, not "store an empty string" — an empty system
    // prompt and no system prompt are the same thing to a model, but `null` is
    // distinguishable from a real value later.
    const temp = temperature.trim()
    const tokens = maxTokens.trim()

    update.mutate(
      {
        id: conversationId,
        systemPrompt: systemPrompt.trim() ? systemPrompt : null,
        temperature: temp ? Number(temp) : null,
        maxTokens: tokens ? Number(tokens) : null,
      },
      { onSuccess: () => onOpenChange(false) },
    )
  }

  const tempNum = temperature.trim() ? Number(temperature) : null
  const tempInvalid = tempNum !== null && (Number.isNaN(tempNum) || tempNum < 0 || tempNum > 2)
  const tokensNum = maxTokens.trim() ? Number(maxTokens) : null
  const tokensInvalid =
    tokensNum !== null && (Number.isNaN(tokensNum) || !Number.isInteger(tokensNum) || tokensNum <= 0)

  return (
    <ResponsiveDialog open={open} onOpenChange={onOpenChange}>
      <ResponsiveDialogContent className="sm:max-w-md">
        <ResponsiveDialogHeader>
          <ResponsiveDialogTitle>Conversation settings</ResponsiveDialogTitle>
          <ResponsiveDialogDescription>
            {conversationId
              ? "These apply to this conversation only. Leave a field empty to use the default."
              : "Send a message first. Settings attach to a conversation, and this one has not started yet."}
          </ResponsiveDialogDescription>
        </ResponsiveDialogHeader>

        {/*
          `@container/settings` makes the two numeric fields stack when the dialog
          itself is narrow. The dialog is capped at `sm:max-w-md` on desktop but is
          full-width minus a small gutter on a phone, and two inputs plus their
          labels do not fit side by side below ~24rem of dialog width.
        */}
        <div className="min-h-0 flex-1 overflow-x-hidden overflow-y-auto px-4 pt-3 pb-4 sm:-mx-2 sm:px-2 @container/settings space-y-4 sm:pt-0 sm:pb-0">
          <div className="space-y-2">
            <Label htmlFor="setting-system">Custom instructions</Label>
            <textarea
              id="setting-system"
              value={systemPrompt}
              onChange={(e) => setSystemPrompt(e.target.value)}
              disabled={!conversationId}
              rows={4}
              placeholder="You are a concise assistant…"
              className="flex w-full rounded-md border border-input bg-transparent px-3 py-2 text-sm shadow-xs outline-none placeholder:text-muted-foreground focus-visible:border-ring focus-visible:ring-ring/50 focus-visible:ring-[3px] disabled:cursor-not-allowed disabled:opacity-50"
            />
            <p className="text-xs text-muted-foreground">
              Prepended to every request in this conversation. For instructions that should apply to
              every conversation, use Personalization in the console.
            </p>
          </div>

          {/* One column until the dialog is at least @sm (24rem), then the pair
              sits side by side exactly as before. */}
          <div className="grid grid-cols-1 gap-3 @sm/settings:grid-cols-2">
            <div className="space-y-2">
              <Label htmlFor="setting-temp">Temperature</Label>
              <Input
                id="setting-temp"
                type="number"
                step="0.1"
                min="0"
                max="2"
                value={temperature}
                onChange={(e) => setTemperature(e.target.value)}
                disabled={!conversationId}
                placeholder="default"
                aria-invalid={tempInvalid}
              />
            </div>
            <div className="space-y-2">
              <Label htmlFor="setting-tokens">Max output tokens</Label>
              <Input
                id="setting-tokens"
                type="number"
                min="1"
                value={maxTokens}
                onChange={(e) => setMaxTokens(e.target.value)}
                disabled={!conversationId}
                placeholder="default"
                aria-invalid={tokensInvalid}
              />
            </div>
          </div>
          {(tempInvalid || tokensInvalid) && (
            <p className="text-xs text-destructive">
              Temperature must be between 0 and 2; max tokens must be a whole number above 0.
            </p>
          )}
        </div>

        <ResponsiveDialogFooter>
          <Button variant="outline" onClick={() => onOpenChange(false)}>
            Cancel
          </Button>
          <Button
            onClick={save}
            disabled={!conversationId || tempInvalid || tokensInvalid || update.isPending}
          >
            {update.isPending ? "Saving…" : "Save"}
          </Button>
        </ResponsiveDialogFooter>
      </ResponsiveDialogContent>
    </ResponsiveDialog>
  )
}
