"use client"

import * as React from "react"
import { useQuery } from "@tanstack/react-query"
import { useNavigate } from "react-router-dom"
import { ServerIcon, SettingsIcon } from "lucide-react"
import {
  Command,
  CommandDialog,
  CommandEmpty,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
  CommandShortcut,
} from "@/components/ui/command"
import { useMe, useProviders } from "@/hooks/useApi"
import api from "@/lib/api"
import { hasPermission } from "@waypoint/types"

export type ConsoleSearchPage = {
  title: string
  url: string
  icon?: React.ReactNode
  group?: string
}

type SettingRow = {
  key: string
  label: string
  group: string
  description: string
}

/**
 * The console's command palette: every page, the provider catalogue, and the
 * settings rows. Opening it on a phone is the sidebar's search row; choosing a
 * result closes the overlay and navigates the console document.
 */
export function ConsoleSearchDialog({
  open,
  onOpenChange,
  pages,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  pages: ConsoleSearchPage[]
}) {
  const navigate = useNavigate()
  const { data: me } = useMe()
  const permissions = me?.permissions ?? []
  const canViewProviders = hasPermission(permissions, "accounts.view")
  const canManageSettings = hasPermission(permissions, "settings.manage")
  const [query, setQuery] = React.useState("")

  React.useEffect(() => {
    if (!open) setQuery("")
  }, [open])

  const { data: providers = [] } = useProviders({ enabled: open && canViewProviders })
  const { data: settingRows = [] } = useQuery({
    queryKey: ["instance-settings"],
    queryFn: () => api.get("/settings/instance").then((r) => r.data.data.settings as SettingRow[]),
    enabled: open && canManageSettings,
  })

  const searching = query.trim().length > 0
  const go = (url: string) => {
    onOpenChange(false)
    navigate(url)
  }

  return (
    <CommandDialog
      open={open}
      onOpenChange={onOpenChange}
      title="Search console"
      description="Search pages, providers and settings"
      showCloseButton
      className="sm:max-w-xl [&_[data-slot=dialog-close]]:top-2.5! [&_[data-slot=dialog-close]]:end-2! [&_[data-slot=dialog-content]]:p-0"
    >
      <Command>
        <CommandInput
          wrapperClassName="pe-10"
          value={query}
          onValueChange={setQuery}
          placeholder="Search pages, providers, settings..."
        />
        <CommandList className="max-h-[60dvh] max-md:max-h-none! max-md:min-h-0 max-md:flex-1">
          <CommandEmpty>No matching console pages.</CommandEmpty>
          <CommandGroup heading="Pages">
            {pages.map((page) => (
              <CommandItem
                key={page.url}
                value={`${page.title} ${page.group ?? ""}`}
                onSelect={() => go(page.url)}
              >
                {page.icon}
                <span>{page.title}</span>
              </CommandItem>
            ))}
          </CommandGroup>

          {searching && canViewProviders && providers.length > 0 ? (
            <CommandGroup heading="Providers">
              {providers.map((provider) => (
                <CommandItem
                  key={provider.name}
                  value={`${provider.label} ${provider.name}`}
                  onSelect={() => go(`/providers/${provider.name.replace(/_/g, "-")}`)}
                >
                  <ServerIcon />
                  <span>{provider.label}</span>
                  <CommandShortcut className="max-w-[45%] truncate tracking-normal">
                    {provider.name}
                  </CommandShortcut>
                </CommandItem>
              ))}
            </CommandGroup>
          ) : null}

          {searching && canManageSettings ? (
            <CommandGroup heading="Settings">
              {settingRows.map((row) => {
                const group = row.group || "General"
                return (
                  <CommandItem
                    key={row.key}
                    value={`${row.label} ${group} ${row.key} ${row.description}`}
                    onSelect={() => go(`/settings?tab=${encodeURIComponent(group)}`)}
                  >
                    <SettingsIcon />
                    <span>{row.label}</span>
                    <CommandShortcut className="text-sm tracking-normal">{group}</CommandShortcut>
                  </CommandItem>
                )
              })}
              <CommandItem
                value="Budgets Settings"
                onSelect={() => go("/settings?tab=Budgets")}
              >
                <SettingsIcon />
                <span>Budgets</span>
                <CommandShortcut className="text-sm tracking-normal">Settings</CommandShortcut>
              </CommandItem>
              <CommandItem
                value="Legal Settings"
                onSelect={() => go("/settings?tab=Legal")}
              >
                <SettingsIcon />
                <span>Legal</span>
                <CommandShortcut className="text-sm tracking-normal">Settings</CommandShortcut>
              </CommandItem>
            </CommandGroup>
          ) : null}
        </CommandList>
      </Command>
    </CommandDialog>
  )
}

