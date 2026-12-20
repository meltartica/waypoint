/**
 * Change-password dialog for the Account page.
 *
 * The form lives in a modal/drawer so the profile page stays compact instead of
 * reserving a permanent three-field block for a rare action.
 */
import { useState, type FormEvent } from "react"
import { useMutation } from "@tanstack/react-query"
import api from "@/lib/api"
import { toast } from "@/lib/notify"
import { Button } from "@/components/ui/button"
import { Field, FieldDescription, FieldError, FieldLabel } from "@/components/ui/field"
import { Input } from "@/components/ui/input"
import { Spinner } from "@/components/ui/spinner"
import {
  ResponsiveDialog,
  ResponsiveDialogContent,
  ResponsiveDialogDescription,
  ResponsiveDialogFooter,
  ResponsiveDialogHeader,
  ResponsiveDialogTitle,
} from "@/components/ui/responsive-dialog"

function failure(err: any, fallback: string) {
  return {
    code: err?.response?.data?.error?.code as string | undefined,
    message: err?.response?.data?.error?.message ?? err?.message ?? fallback,
  }
}

export function AccountPasswordDialog({
  open,
  onOpenChange,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
}) {
  const [currentPassword, setCurrentPassword] = useState("")
  const [newPassword, setNewPassword] = useState("")
  const [confirmPassword, setConfirmPassword] = useState("")
  const [currentPasswordError, setCurrentPasswordError] = useState<string | null>(null)
  const [newPasswordError, setNewPasswordError] = useState<string | null>(null)
  const [confirmPasswordError, setConfirmPasswordError] = useState<string | null>(null)
  const [passwordFormError, setPasswordFormError] = useState<string | null>(null)

  const changePassword = useMutation({
    mutationFn: (body: { currentPassword: string; newPassword: string }) =>
      api.post("/account/password", body).then((r) => r.data),
    onSuccess: () => {
      setCurrentPassword("")
      setNewPassword("")
      setConfirmPassword("")
      setCurrentPasswordError(null)
      setNewPasswordError(null)
      setConfirmPasswordError(null)
      setPasswordFormError(null)
      toast.success("Password changed")
      onOpenChange(false)
    },
    onError: (err) => {
      const { code, message } = failure(err, "Could not change your password.")
      if (code === "PASSWORD_INCORRECT") setCurrentPasswordError(message)
      else if (code === "PASSWORD_NOT_SET") setPasswordFormError(message)
      else if (code === "VALIDATION_ERROR") setNewPasswordError(message)
      else setPasswordFormError(message)
    },
  })

  const submit = (event: FormEvent) => {
    event.preventDefault()
    if (changePassword.isPending) return
    let invalid = false
    if (!currentPassword) {
      setCurrentPasswordError("Enter your current password.")
      invalid = true
    } else setCurrentPasswordError(null)
    if (newPassword.length < 8) {
      setNewPasswordError("Use at least 8 characters.")
      invalid = true
    } else if (newPassword.length > 128) {
      setNewPasswordError("Use 128 characters or fewer.")
      invalid = true
    } else setNewPasswordError(null)
    if (confirmPassword !== newPassword) {
      setConfirmPasswordError("The two passwords do not match.")
      invalid = true
    } else setConfirmPasswordError(null)
    if (invalid) return
    setPasswordFormError(null)
    changePassword.mutate({ currentPassword, newPassword })
  }

  return (
    <ResponsiveDialog open={open} onOpenChange={onOpenChange}>
      <ResponsiveDialogContent className="sm:max-w-md">
        <ResponsiveDialogHeader>
          <ResponsiveDialogTitle>Change password</ResponsiveDialogTitle>
          <ResponsiveDialogDescription>
            Enter your current password, then choose a new one.
          </ResponsiveDialogDescription>
        </ResponsiveDialogHeader>
        <form onSubmit={submit} className="flex min-h-0 flex-1 flex-col">
          <div className="min-h-0 flex-1 space-y-4 overflow-x-hidden overflow-y-auto px-4 pt-3 pb-4 sm:-mx-2 sm:px-2 sm:pt-0 sm:pb-0">
            <Field data-invalid={currentPasswordError ? true : undefined}>
              <FieldLabel htmlFor="account-current-password">Current password</FieldLabel>
              <Input
                id="account-current-password"
                type="password"
                value={currentPassword}
                autoComplete="current-password"
                aria-invalid={currentPasswordError ? true : undefined}
                onChange={(event) => {
                  setCurrentPassword(event.target.value)
                  if (currentPasswordError) setCurrentPasswordError(null)
                }}
              />
              {currentPasswordError ? <FieldError>{currentPasswordError}</FieldError> : null}
            </Field>
            <Field data-invalid={newPasswordError ? true : undefined}>
              <FieldLabel htmlFor="account-new-password">New password</FieldLabel>
              <Input
                id="account-new-password"
                type="password"
                value={newPassword}
                autoComplete="new-password"
                aria-invalid={newPasswordError ? true : undefined}
                onChange={(event) => {
                  setNewPassword(event.target.value)
                  if (newPasswordError) setNewPasswordError(null)
                }}
              />
              <FieldDescription>Use at least 8 characters.</FieldDescription>
              {newPasswordError ? <FieldError>{newPasswordError}</FieldError> : null}
            </Field>
            <Field data-invalid={confirmPasswordError ? true : undefined}>
              <FieldLabel htmlFor="account-confirm-password">Confirm new password</FieldLabel>
              <Input
                id="account-confirm-password"
                type="password"
                value={confirmPassword}
                autoComplete="new-password"
                aria-invalid={confirmPasswordError ? true : undefined}
                onChange={(event) => {
                  setConfirmPassword(event.target.value)
                  if (confirmPasswordError) setConfirmPasswordError(null)
                }}
              />
              {confirmPasswordError ? <FieldError>{confirmPasswordError}</FieldError> : null}
            </Field>
            {passwordFormError ? <FieldError>{passwordFormError}</FieldError> : null}
          </div>
          <ResponsiveDialogFooter>
            <Button type="button" variant="outline" onClick={() => onOpenChange(false)}>
              Cancel
            </Button>
            <Button type="submit" disabled={changePassword.isPending}>
              {changePassword.isPending ? <Spinner /> : null}
              Change password
            </Button>
          </ResponsiveDialogFooter>
        </form>
      </ResponsiveDialogContent>
    </ResponsiveDialog>
  )
}
