"use client"

import * as React from "react"
import {
  columnFilteringFeature,
  columnVisibilityFeature,
  createFilteredRowModel,
  createPaginatedRowModel,
  createSortedRowModel,
  createTableHook,
  FlexRender,
  rowPaginationFeature,
  rowSortingFeature,
  tableFeatures,
  type ColumnDef,
  type ColumnVisibilityState,
  type RowData,
  type SortingState,
} from "@tanstack/react-table"
import {
  IconArrowDown,
  IconArrowUp,
  IconChevronDown,
  IconChevronLeft,
  IconChevronRight,
  IconChevronsLeft,
  IconSelector,
  IconChevronsRight,
  IconLayoutColumns,
} from "@tabler/icons-react"
import { Button } from "@/components/ui/button"
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"
import { Empty, EmptyHeader, EmptyTitle } from "@/components/ui/empty"
import { Label } from "@/components/ui/label"
import { ScrollArea } from "@/components/ui/scroll-area"
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select"
import { Skeleton } from "@/components/ui/skeleton"
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table"
import { useFillHeight } from "@/hooks/use-fill-height"

/**
 * The shared table shell.
 *
 * Every data table in the dashboard goes through this, so sorting, sticky
 * headers, the scroll cap, the loading state and the empty state behave the same
 * everywhere and exist once. Before this, `recent-requests-table` carried its own
 * copy of the whole shell while four other tables hand-rolled sorting with their
 * own `sortKey`/`direction` state — which is why a column header meant different
 * things on different pages.
 *
 * Built on `createTableHook` (TanStack Table v9). That factory is what makes the
 * generics tractable here: it binds the feature set once and hands back a
 * pre-typed column helper and hook, so a table only declares its columns.
 */

export const appFeatures = tableFeatures({
  columnFilteringFeature,
  columnVisibilityFeature,
  rowPaginationFeature,
  rowSortingFeature,
  filteredRowModel: createFilteredRowModel(),
  paginatedRowModel: createPaginatedRowModel(),
  sortedRowModel: createSortedRowModel(),
})

const { createAppColumnHelper, useAppTable } = createTableHook({
  features: appFeatures,
})

export { createAppColumnHelper, useAppTable }
export type AppFeatures = typeof appFeatures

/**
 * Per-column layout hints, set as `meta` on a column definition.
 *
 * The table is `w-full` + `table-fixed`, so widths here are honoured exactly and
 * the slack is distributed **by these proportions** rather than being dumped on
 * whichever column happens to have the widest content. That was the original
 * complaint: with `table-layout: auto` a "Cache read" column rendered wider than
 * "Input" for numbers of the same length, and once the numeric columns were
 * pinned the leftover width all landed on the first column — 1076px of empty
 * space on a wide monitor.
 *
 * Give every column a width except the one that should absorb the remainder;
 * `table-fixed` splits any unclaimed space equally among the rest.
 */
export interface DataTableColumnMeta {
  /** Applied to both the header and every body cell in the column. */
  className?: string
}

/** Reads `meta.className` without threading the feature generics through. */
function metaClass(columnDef: { meta?: unknown }): string | undefined {
  return (columnDef.meta as DataTableColumnMeta | undefined)?.className
}

/** A column definition for this feature set. */
export type AppColumnDef<TData extends RowData> = ColumnDef<AppFeatures, TData, any>

/**
 * A sortable column header.
 *
 * Takes the `column` from a column definition's `header` render prop rather than
 * reading it from context, which is how the shadcn data-table does it and keeps
 * this usable outside the table too. The column is typed structurally so callers
 * do not have to thread the feature generics through.
 */
export function SortableHeader({
  column,
  title,
  align = "left",
}: {
  column: {
    getCanSort: () => boolean
    getIsSorted: () => false | "asc" | "desc"
    getToggleSortingHandler: () => ((event: unknown) => void) | undefined
  }
  title: string
  align?: "left" | "right"
}) {
  if (!column.getCanSort()) {
    return <span className={align === "right" ? "block text-right" : undefined}>{title}</span>
  }

  const sorted = column.getIsSorted()
  const Icon = sorted === "asc" ? IconArrowUp : sorted === "desc" ? IconArrowDown : IconSelector
  const icon = <Icon className="size-3.5 shrink-0" />

  return (
    <button
      type="button"
      onClick={column.getToggleSortingHandler()}
      title={`Sort by ${title}`}
      className={`inline-flex w-full items-center gap-1 font-medium hover:text-foreground ${
        sorted ? "text-foreground" : "text-muted-foreground"
      } ${align === "right" ? "justify-end" : ""}`}
    >
      {/*
        `align="right"` has to actually move the header, not just reverse the
        icon: the numeric cells are right-aligned, so a left-aligned header sat
        over a right-aligned column and the two read as misaligned.

        The icon goes BEFORE the label when right-aligned, which leaves the
        label's right edge flush with the cell's — the same edge the numbers end
        on. Keeping the label first would flush the icon instead and offset the
        label by the icon's width.
      */}
      {align === "right" && icon}
      <span>{title}</span>
      {align === "left" && icon}
    </button>
  )
}

export interface DataTableProps<TData extends RowData> {
  columns: AppColumnDef<TData>[]
  data: TData[]
  loading?: boolean
  /** Shown centred in place of the body when `data` is empty. */
  emptyLabel?: string
  /** Stable row identity; falls back to the row index. */
  getRowId?: (row: TData, index: number) => string
  /**
   * Pagination is opt-in: a five-row usage breakdown does not need a footer, and
   * the request log — which does — turns it on.
   */
  pagination?: boolean
  /** Column show/hide menu. Opt-in for the same reason. */
  columnToggle?: boolean
  initialPageSize?: number
  initialSorting?: SortingState
  /** Extra classes for the scroll container. */
  className?: string
  /**
   * Take the parent's remaining height rather than a share of the viewport.
   *
   * Set this when the page already establishes a bounded flex column (`h-full` +
   * `min-h-0`). Without it the table caps itself against the *window* and can end
   * up taller than the box it was given — see the `fill` doc on the component.
   */
  fill?: boolean
  /**
   * Floor for the table's width, in px. Below it the table scrolls sideways.
   *
   * Percentage column widths have no minimum, so `table-fixed` honours them all
   * the way down: measured at a 390px viewport, the price columns in `/models`
   * were **32px** wide with their contents overflowing — numbers and headers
   * spilling into each other, which reads as the columns "colliding".
   *
   * A floor turns that into a horizontal scroll, which is the honest presentation
   * for a table that genuinely has more columns than a phone can show. The
   * alternative — hiding columns — loses data the page exists to present.
   *
   * Deliberately per-table rather than one global number: `/quota` has six numeric
   * columns, `/models` has eight of mixed width, and a single value would either
   * force scrolling where nothing overflows or leave a wide table still crushed.
   */
  minWidth?: number
}

export function DataTable<TData extends RowData>({
  columns,
  data,
  loading = false,
  emptyLabel = "Nothing to show.",
  getRowId,
  pagination = false,
  columnToggle = false,
  initialPageSize = 10,
  initialSorting = [],
  className,
  /*
   * Fill the parent's remaining height instead of taking a share of the viewport.
   *
   * `useFillHeight` caps a table at ~85% of the enclosing scroller, which is right
   * for a page that simply flows and scrolls as a whole. It is WRONG for a page
   * that already owns its height with a flex column: that page hands the table a
   * definite box, and the only surprising thing the table can do is ignore it.
   *
   * Measured on `/models`, where the table sat in a 552px flex child while being
   * capped at 626px (85% of the 736px page viewport). The cap exceeded the box, so
   * the table was clipped by its parent rather than scrolling: 10 rows rendered,
   * `scrollHeight 650 > clientHeight 626`, and no way to reach the last ones.
   * The two numbers come from different measurements, which is why it looked
   * fine in isolation and broken on the page.
   */
  fill = false,
  minWidth,
}: DataTableProps<TData>) {
  const [sorting, setSorting] = React.useState<SortingState>(initialSorting)
  const [columnVisibility, setColumnVisibility] = React.useState<ColumnVisibilityState>({})
  /*
   * Pagination state is passed only when a pager is rendered.
   *
   * That is not enough to stop the slicing. The pagination feature is registered
   * on every table here (`appFeatures`), and its default page size is ten, so a
   * caller that omits `pagination` still renders ten rows — with no pager and no
   * way to reach the rest. Every list that can exceed ten rows must therefore
   * pass `pagination` and its own `initialPageSize`; the callers carry notes
   * saying so because this has been rediscovered more than once. The model
   * catalogue was the last one to learn it, showing ten of 91 models.
   *
   * The real fix would be to register `rowPaginationFeature` only for tables
   * that opt in, so the two cannot disagree at all; that is a change to the
   * shared feature set, not to one call site, and it is not needed to make any
   * current page correct.
   */
  const [pageState, setPageState] = React.useState({ pageIndex: 0, pageSize: initialPageSize })
  // Grow with the rows up to the space left in the window, then scroll.
  const { ref, style } = useFillHeight()

  const table = useAppTable({
    data,
    columns,
    state: {
      sorting,
      columnVisibility,
      ...(pagination ? { pagination: pageState } : {}),
    },
    ...(getRowId ? { getRowId } : {}),
    onSortingChange: setSorting,
    onColumnVisibilityChange: setColumnVisibility,
    onPaginationChange: setPageState,
  })

  if (loading) {
    return (
      <div className="space-y-3 p-4">
        {Array.from({ length: 4 }).map((_, i) => (
          <Skeleton key={i} className="h-8 w-full" />
        ))}
      </div>
    )
  }

  /*
   * The empty state deliberately renders the header row as well. Replacing the
   * whole table with a centred message loses the column names, so an operator
   * cannot tell which figures are missing.
   */
  const rows = table.getRowModel().rows

  return (
    <div className={fill ? "flex min-h-0 flex-1 flex-col gap-3" : "flex flex-col gap-3"}>
      <ScrollArea
        ref={fill ? undefined : ref}
        /*
         * Full width: a data table should use the space it is given.
         *
         * The earlier `w-fit` was an overcorrection. It did fix the column
         * *proportions*, but by shrinking the table to its content — so on a wide
         * monitor every table sat in a narrow strip with the page mostly empty.
         * The proportions are now handled by `table-fixed` plus per-column widths
         * (see `DataTableColumnMeta`), which fills the width *and* keeps the
         * columns deliberate instead of letting one absorb all the slack.
         */
        className={`w-full rounded-lg border ${fill ? "min-h-0 flex-1" : ""} ${className ?? ""}`}
        /*
         * The cap sits on the viewport (which fills the root), leaving the root
         * content-height so a short table is not padded out to the cap.
         *
         * In `fill` mode there is no cap to apply: the root is a flex child with
         * a definite height, and the viewport's `height: 100%` already makes it
         * exactly that. Applying a viewport-fraction cap here would reintroduce
         * the mismatch `fill` exists to remove.
         */
        viewportStyle={fill ? undefined : style}
      >
        {/* Horizontal scrolling belongs to the scroll area, so the table's own
            wrapper must not scroll internally.
            `minWidth` floors the table so narrow screens scroll instead of
            crushing the columns — see the prop's doc comment. */}
        <Table
          className="table-fixed"
          containerClassName="overflow-visible"
          style={minWidth ? { minWidth: `${minWidth}px` } : undefined}
        >
          <TableHeader className="sticky top-0 z-10 bg-muted">
            {table.getHeaderGroups().map((headerGroup) => (
              <TableRow key={headerGroup.id}>
                {headerGroup.headers.map((header) => (
                  <TableHead
                    key={header.id}
                    colSpan={header.colSpan}
                    className={metaClass(header.column.columnDef)}
                  >
                    {header.isPlaceholder ? null : <FlexRender header={header} />}
                  </TableHead>
                ))}
              </TableRow>
            ))}
          </TableHeader>
          <TableBody>
            {rows.length > 0 ? (
              rows.map((row) => (
                <TableRow key={row.id}>
                  {row.getVisibleCells().map((cell) => (
                    <TableCell key={cell.id} className={metaClass(cell.column.columnDef)}>
                      <FlexRender cell={cell} />
                    </TableCell>
                  ))}
                </TableRow>
              ))
            ) : (
              <TableRow>
                <TableCell colSpan={table.getAllLeafColumns().length} className="h-24 p-0">
                  <Empty className="w-full border">
                    <EmptyHeader>
                      <EmptyTitle>{emptyLabel}</EmptyTitle>
                    </EmptyHeader>
                  </Empty>
                </TableCell>
              </TableRow>
            )}
          </TableBody>
        </Table>
      </ScrollArea>

      {(columnToggle || pagination) && (
        <div className="flex items-center justify-end gap-4 px-1">
          {columnToggle && <ColumnToggle table={table} />}
          {pagination && <Pagination table={table} />}
        </div>
      )}
    </div>
  )
}

/**
 * The table instance is typed by the hook's generics; these two controls only use
 * a handful of members, so they are declared structurally rather than threading
 * `AppFeatures` and `TData` through a second component.
 */
interface TableControls {
  getAllColumns: () => Array<{
    id: string
    accessorFn?: unknown
    getCanHide: () => boolean
    getIsVisible: () => boolean
    toggleVisibility: (value: boolean) => void
  }>
  state: { pagination: { pageIndex: number; pageSize: number } }
  setPageSize: (size: number) => void
  setPageIndex: (index: number) => void
  getPageCount: () => number
  getCanPreviousPage: () => boolean
  getCanNextPage: () => boolean
  previousPage: () => void
  nextPage: () => void
}

function ColumnToggle({ table }: { table: TableControls }) {
  return (
    <DropdownMenu>
      <DropdownMenuTrigger render={<Button variant="outline" size="sm" />}>
        <IconLayoutColumns />
        <span className="hidden lg:inline">Columns</span>
        <IconChevronDown />
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-44">
        {table
          .getAllColumns()
          .filter((column) => column.accessorFn !== undefined && column.getCanHide())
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
  )
}

function Pagination({ table }: { table: TableControls }) {
  return (
    <div className="flex w-full items-center gap-4">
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
      <div className="text-sm font-medium">
        Page {table.state.pagination.pageIndex + 1} of {table.getPageCount()}
      </div>
      <div className="ms-auto flex items-center gap-2">
        <Button
          variant="outline"
          size="icon"
          className="hidden size-8 lg:flex"
          onClick={() => table.setPageIndex(0)}
          disabled={!table.getCanPreviousPage()}
        >
          <span className="sr-only">Go to first page</span>
          <IconChevronsLeft />
        </Button>
        <Button
          variant="outline"
          size="icon"
          className="size-8"
          onClick={() => table.previousPage()}
          disabled={!table.getCanPreviousPage()}
        >
          <span className="sr-only">Go to previous page</span>
          <IconChevronLeft />
        </Button>
        <Button
          variant="outline"
          size="icon"
          className="size-8"
          onClick={() => table.nextPage()}
          disabled={!table.getCanNextPage()}
        >
          <span className="sr-only">Go to next page</span>
          <IconChevronRight />
        </Button>
        <Button
          variant="outline"
          size="icon"
          className="hidden size-8 lg:flex"
          onClick={() => table.setPageIndex(table.getPageCount() - 1)}
          disabled={!table.getCanNextPage()}
        >
          <span className="sr-only">Go to last page</span>
          <IconChevronsRight />
        </Button>
      </div>
    </div>
  )
}
