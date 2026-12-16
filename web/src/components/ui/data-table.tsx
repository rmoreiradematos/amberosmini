import { flexRender, getCoreRowModel, getFilteredRowModel, getPaginationRowModel, getSortedRowModel, useReactTable, type ColumnDef, type PaginationState, type SortingState } from "@tanstack/react-table";
import { ArrowDown, ArrowUp, ChevronLeft, ChevronRight, ChevronsUpDown, Search } from "lucide-react";
import { useState, type ReactNode } from "react";
import { cn } from "./utils";

export type { ColumnDef };

/**
 * Our own data table on TanStack Table (headless) + our primitives, like
 * Amber's <DataTable>: typed columns, sorting, global search, empty/loading states,
 * and pagination so thousands of rows never all reach the DOM.
 */
export function DataTable<T>({
  data,
  columns,
  loading,
  empty = "Nothing here yet.",
  searchPlaceholder,
  onRowClick,
  toolbar,
  initialSort,
  pageSize = 50,
}: {
  data: T[] | undefined;
  columns: ColumnDef<T, any>[];
  loading?: boolean;
  empty?: ReactNode;
  searchPlaceholder?: string;
  onRowClick?: (row: T) => void;
  toolbar?: ReactNode;
  initialSort?: SortingState;
  pageSize?: number;
}) {
  const [sorting, setSorting] = useState<SortingState>(initialSort ?? []);
  const [globalFilter, setGlobalFilter] = useState("");
  const [pagination, setPagination] = useState<PaginationState>({ pageIndex: 0, pageSize });
  const table = useReactTable({
    data: data ?? [],
    columns,
    state: { sorting, globalFilter, pagination },
    onSortingChange: setSorting,
    onGlobalFilterChange: (v) => {
      setGlobalFilter(v);
      setPagination((p) => ({ ...p, pageIndex: 0 }));
    },
    onPaginationChange: setPagination,
    getCoreRowModel: getCoreRowModel(),
    getSortedRowModel: getSortedRowModel(),
    getFilteredRowModel: getFilteredRowModel(),
    getPaginationRowModel: getPaginationRowModel(),
  });
  const rows = table.getRowModel().rows;
  const total = table.getFilteredRowModel().rows.length;
  const from = pagination.pageIndex * pagination.pageSize;

  return (
    <div>
      {(searchPlaceholder || toolbar) && (
        <div className="flex items-center gap-3 border-b border-line px-4 py-2.5">
          {searchPlaceholder && (
            <label className="flex h-8 flex-1 items-center gap-2 rounded-lg border border-line px-2.5 text-[13px] focus-within:border-stone-400">
              <Search aria-hidden className="size-3.5 text-muted" />
              <input value={globalFilter} onChange={(e) => setGlobalFilter(e.target.value)} placeholder={searchPlaceholder} aria-label={searchPlaceholder} className="flex-1 bg-transparent outline-none" />
            </label>
          )}
          {toolbar}
        </div>
      )}
      <div className="overflow-x-auto">
        <table className="w-full text-left text-[13px]">
          <thead>
            {table.getHeaderGroups().map((hg) => (
              <tr key={hg.id} className="border-b border-line text-[11.5px] text-muted">
                {hg.headers.map((h) => {
                  const sorted = h.column.getIsSorted();
                  return (
                    <th key={h.id} className="px-4 py-2.5 font-medium whitespace-nowrap" aria-sort={sorted === "asc" ? "ascending" : sorted === "desc" ? "descending" : undefined}>
                      {h.column.getCanSort() ? (
                        <button className="inline-flex items-center gap-1 hover:text-ink" onClick={h.column.getToggleSortingHandler()}>
                          {flexRender(h.column.columnDef.header, h.getContext())}
                          {sorted === "asc" ? <ArrowUp className="size-3" /> : sorted === "desc" ? <ArrowDown className="size-3" /> : <ChevronsUpDown className="size-3 opacity-40" />}
                        </button>
                      ) : (
                        flexRender(h.column.columnDef.header, h.getContext())
                      )}
                    </th>
                  );
                })}
              </tr>
            ))}
          </thead>
          <tbody className="divide-y divide-line">
            {loading &&
              Array.from({ length: 4 }).map((_, i) => (
                <tr key={i} aria-hidden>
                  {columns.map((_, j) => (
                    <td key={j} className="px-4 py-3">
                      <div className="h-3 w-3/4 animate-pulse rounded bg-stone-100" />
                    </td>
                  ))}
                </tr>
              ))}
            {!loading &&
              rows.map((r) => (
                <tr key={r.id} onClick={onRowClick ? () => onRowClick(r.original) : undefined} className={cn(onRowClick && "cursor-pointer hover:bg-stone-50")}>
                  {r.getVisibleCells().map((c) => (
                    <td key={c.id} className="px-4 py-2.5 align-middle">
                      {flexRender(c.column.columnDef.cell, c.getContext())}
                    </td>
                  ))}
                </tr>
              ))}
          </tbody>
        </table>
        {!loading && !rows.length && <div className="px-4 py-10 text-center text-[13px] text-muted">{globalFilter ? `No results for “${globalFilter}”.` : empty}</div>}
      </div>
      {!loading && total > pagination.pageSize && (
        <nav aria-label="Pagination" className="flex items-center justify-end gap-3 border-t border-line px-4 py-2 text-[12.5px] text-muted">
          <span className="num">
            {(from + 1).toLocaleString("en-US")}–{Math.min(from + pagination.pageSize, total).toLocaleString("en-US")} of {total.toLocaleString("en-US")}
          </span>
          <button aria-label="Previous page" disabled={!table.getCanPreviousPage()} onClick={() => table.previousPage()} className="grid size-7 place-items-center rounded-md border border-line text-ink hover:bg-stone-50 disabled:opacity-40">
            <ChevronLeft className="size-3.5" />
          </button>
          <button aria-label="Next page" disabled={!table.getCanNextPage()} onClick={() => table.nextPage()} className="grid size-7 place-items-center rounded-md border border-line text-ink hover:bg-stone-50 disabled:opacity-40">
            <ChevronRight className="size-3.5" />
          </button>
        </nav>
      )}
    </div>
  );
}
