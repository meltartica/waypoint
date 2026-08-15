"use client"

import * as React from "react"
import {
  columnFilteringFeature,
  columnVisibilityFeature,
  createColumnHelper,
  createFilteredRowModel,
  createPaginatedRowModel,
  createSortedRowModel,
  FlexRender,
  rowPaginationFeature,
  rowSortingFeature,
  tableFeatures,
  useTable,
  type ColumnVisibilityState,
  type SortingState,
} from "@tanstack/react-table"
import {
  IconChevronDown,
  IconChevronLeft,
  IconChevronRight,
  IconChevronsLeft,
  IconChevronsRight,
  IconLayoutColumns,
} from "@tabler/icons-react"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import {
  Drawer,
  DrawerClose,
  DrawerContent,
  DrawerDescription,
  DrawerFooter,
  DrawerHeader,
  DrawerTitle,
  DrawerTrigger,
} from "@/components/ui/drawer"
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"
import { Label } from "@/components/ui/label"
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select"
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table"
import { providerLabels, providerLogos, toUrlName } from "@/pages/Providers"
import {
  Empty,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from "@/components/ui/empty"
import { Inbox } from "lucide-react"

const features = tableFeatures({
  columnFilteringFeature,
  columnVisibilityFeature,
  rowPaginationFeature,
  rowSortingFeature,
  filteredRowModel: createFilteredRowModel(),
  paginatedRowModel: createPaginatedRowModel(),
  sortedRowModel: createSortedRowModel(),
})

export interface RecentRequest {
  id: string
  provider: string
  model: string
  inputTokens: number
  outputTokens: number
  savedTokens: number
  cost: number
  status: string
  latencyMs: number
  timestamp: string
}

const columnHelper = createColumnHelper<typeof features, RecentRequest>()

function formatNumber(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}K`
  return String(n)
}

function ProviderCell({ provider }: { provider: string }) {
  const urlName = toUrlName(provider)
  const logo = providerLogos[urlName]
  return (
    <div className="flex items-center gap-2">
      {logo && (
        <img
          src={logo}
          alt=""
          className="h-4 w-4 object-contain dark:grayscale dark:brightness-0 dark:invert"
        />
      )}
      <span className="font-medium">{providerLabels[urlName] ?? provider}</span>
    </div>
  )
}

function RequestDrawer({ req }: { req: RecentRequest }) {
  return (
    <Drawer swipeDirection="right">
      <DrawerTrigger render={<Button variant="link" className="w-fit px-0 text-left text-foreground" />}>
        {req.model}
      </DrawerTrigger>
      <DrawerContent>
        <DrawerHeader className="gap-1">
          <DrawerTitle>{req.model}</DrawerTitle>
          <DrawerDescription>
            Request details from {providerLabels[toUrlName(req.provider)] ?? req.provider}
          </DrawerDescription>
        </DrawerHeader>
        <div className="grid gap-3 px-4 text-sm">
          <div className="flex justify-between border-b pb-2">
            <span className="text-muted-foreground">Status</span>
            <Badge variant={req.status === "success" ? "default" : "destructive"}>
              {req.status}
            </Badge>
          </div>
          <div className="flex justify-between border-b pb-2">
            <span className="text-muted-foreground">Provider</span>
            <span>{providerLabels[toUrlName(req.provider)] ?? req.provider}</span>
          </div>
          <div className="flex justify-between border-b pb-2">
            <span className="text-muted-foreground">Input Tokens</span>
            <span className="tabular-nums">{formatNumber(req.inputTokens)}</span>
          </div>
          <div className="flex justify-between border-b pb-2">
            <span className="text-muted-foreground">Output Tokens</span>
            <span className="tabular-nums">{formatNumber(req.outputTokens)}</span>
          </div>
          <div className="flex justify-between border-b pb-2">
            <span className="text-muted-foreground">Saved</span>
            <span className="tabular-nums">
              {req.savedTokens > 0 ? formatNumber(req.savedTokens) : "—"}
            </span>
          </div>
          <div className="flex justify-between border-b pb-2">
            <span className="text-muted-foreground">Cost</span>
            <span className="tabular-nums">${req.cost.toFixed(4)}</span>
          </div>
          <div className="flex justify-between border-b pb-2">
            <span className="text-muted-foreground">Latency</span>
            <span className="tabular-nums">{req.latencyMs}ms</span>
          </div>
          <div className="flex justify-between">
            <span className="text-muted-foreground">Time</span>
            <span className="tabular-nums">
              {new Date(req.timestamp).toLocaleString()}
            </span>
          </div>
        </div>
        <DrawerFooter>
          <DrawerClose render={<Button variant="outline" />}>
            Close
          </DrawerClose>
        </DrawerFooter>
      </DrawerContent>
    </Drawer>
  )
}

const columns = columnHelper.columns([
  columnHelper.accessor("provider", {
    header: "Provider",
    cell: ({ row }) => <ProviderCell provider={row.original.provider} />,
    enableHiding: false,
  }),
  columnHelper.accessor("model", {
    header: "Model",
    cell: ({ row }) => <RequestDrawer req={row.original} />,
  }),
  columnHelper.accessor(
    (row) => row.inputTokens + row.outputTokens,
    {
      id: "tokens",
      header: () => <div className="w-full text-right">Tokens</div>,
      cell: ({ row }) => (
        <div className="text-right tabular-nums">
          {formatNumber(row.original.inputTokens + row.original.outputTokens)}
        </div>
      ),
    },
  ),
  columnHelper.accessor("latencyMs", {
    header: () => <div className="w-full text-right">Latency</div>,
    cell: ({ row }) => (
      <div className="text-right tabular-nums">{row.original.latencyMs}ms</div>
    ),
  }),
  columnHelper.accessor("status", {
    header: () => <div className="w-full text-right">Status</div>,
    cell: ({ row }) => (
      <div className="text-right">
        <Badge variant={row.original.status === "success" ? "default" : "destructive"}>
          {row.original.status}
        </Badge>
      </div>
    ),
  }),
  columnHelper.accessor("timestamp", {
    header: () => <div className="w-full text-right">Time</div>,
    cell: ({ row }) => (
      <div className="text-right whitespace-nowrap text-muted-foreground tabular-nums">
        {new Date(row.original.timestamp).toLocaleString(undefined, {
          month: "short",
          day: "numeric",
          hour: "2-digit",
          minute: "2-digit",
        })}
      </div>
    ),
  }),
])

export function RecentRequestsDataTable({
  data,
  loading,
  error,
}: {
  data: RecentRequest[]
  loading: boolean
  error: boolean
}) {
  const [columnVisibility, setColumnVisibility] =
    React.useState<ColumnVisibilityState>({})
  const [sorting, setSorting] = React.useState<SortingState>([])
  const [pagination, setPagination] = React.useState({
    pageIndex: 0,
    pageSize: 10,
  })

  const table = useTable({
    features,
    data,
    columns,
    state: { sorting, columnVisibility, pagination },
    getRowId: (row) => row.id,
    onSortingChange: setSorting,
    onColumnVisibilityChange: setColumnVisibility,
    onPaginationChange: setPagination,
  })

  if (loading) {
    return (
      <div className="space-y-3 p-4">
        {Array.from({ length: 5 }).map((_, i) => (
          <div key={i} className="h-8 w-full animate-pulse rounded-md bg-muted" />
        ))}
      </div>
    )
  }

  if (error) {
    return (
      <div className="p-8 text-center text-sm text-muted-foreground">
        Unable to load requests
      </div>
    )
  }

  if (data.length === 0) {
    return (
      <Empty className="border-0">
        <EmptyHeader>
          <EmptyMedia variant="icon">
            <Inbox />
          </EmptyMedia>
          <EmptyTitle>No requests yet</EmptyTitle>
          <EmptyDescription>
            Requests made through the gateway will appear here.
          </EmptyDescription>
        </EmptyHeader>
      </Empty>
    )
  }

  return (
    <div className="flex flex-col gap-4">
      <div className="overflow-x-auto rounded-lg border">
        <Table>
          <TableHeader className="sticky top-0 z-10 bg-muted">
            {table.getHeaderGroups().map((headerGroup) => (
              <TableRow key={headerGroup.id}>
                {headerGroup.headers.map((header) => (
                  <TableHead key={header.id} colSpan={header.colSpan}>
                    {header.isPlaceholder ? null : (
                      <FlexRender header={header} />
                    )}
                  </TableHead>
                ))}
              </TableRow>
            ))}
          </TableHeader>
          <TableBody>
            {table.getRowModel().rows?.length ? (
              table.getRowModel().rows.map((row) => (
                <TableRow key={row.id}>
                  {row.getVisibleCells().map((cell) => (
                    <TableCell key={cell.id}>
                      <FlexRender cell={cell} />
                    </TableCell>
                  ))}
                </TableRow>
              ))
            ) : (
              <TableRow>
                <TableCell colSpan={columns.length} className="h-24 text-center">
                  No results.
                </TableCell>
              </TableRow>
            )}
          </TableBody>
        </Table>
      </div>
      <div className="flex items-center justify-end px-4">
        <div className="flex w-full items-center gap-8 lg:w-fit">
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button variant="outline" size="sm">
                <IconLayoutColumns />
                <span className="hidden lg:inline">Customize Columns</span>
                <IconChevronDown />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="w-44">
              {table
                .getAllColumns()
                .filter(
                  (column) =>
                    typeof column.accessorFn !== "undefined" &&
                    column.getCanHide(),
                )
                .map((column) => (
                  <DropdownMenuCheckboxItem
                    key={column.id}
                    className="capitalize"
                    checked={column.getIsVisible()}
                    onCheckedChange={(value) => column.toggleVisibility(!!value)}
                  >
                    {column.id}
                  </DropdownMenuCheckboxItem>
                ))}
            </DropdownMenuContent>
          </DropdownMenu>
          <div className="hidden items-center gap-2 lg:flex">
            <Label htmlFor="rows-per-page" className="text-sm font-medium">
              Rows per page
            </Label>
            <Select
              value={`${table.state.pagination.pageSize}`}
              onValueChange={(value) => table.setPageSize(Number(value))}
            >
              <SelectTrigger size="sm" className="w-20" id="rows-per-page">
                <SelectValue placeholder={table.state.pagination.pageSize} />
              </SelectTrigger>
              <SelectContent side="top">
                {[10, 20, 30, 40, 50].map((pageSize) => (
                  <SelectItem key={pageSize} value={`${pageSize}`}>
                    {pageSize}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
          <div className="flex w-fit items-center justify-center text-sm font-medium">
            Page {table.state.pagination.pageIndex + 1} of {table.getPageCount()}
          </div>
          <div className="ml-auto flex items-center gap-2 lg:ml-0">
            <Button
              variant="outline"
              className="hidden size-8 lg:flex"
              size="icon"
              onClick={() => table.setPageIndex(0)}
              disabled={!table.getCanPreviousPage()}
            >
              <span className="sr-only">Go to first page</span>
              <IconChevronsLeft />
            </Button>
            <Button
              variant="outline"
              className="size-8"
              size="icon"
              onClick={() => table.previousPage()}
              disabled={!table.getCanPreviousPage()}
            >
              <span className="sr-only">Go to previous page</span>
              <IconChevronLeft />
            </Button>
            <Button
              variant="outline"
              className="size-8"
              size="icon"
              onClick={() => table.nextPage()}
              disabled={!table.getCanNextPage()}
            >
              <span className="sr-only">Go to next page</span>
              <IconChevronRight />
            </Button>
            <Button
              variant="outline"
              className="hidden size-8 lg:flex"
              size="icon"
              onClick={() => table.setPageIndex(table.getPageCount() - 1)}
              disabled={!table.getCanNextPage()}
            >
              <span className="sr-only">Go to last page</span>
              <IconChevronsRight />
            </Button>
          </div>
        </div>
      </div>
    </div>
  )
}
