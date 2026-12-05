'use client'

import { useCallback, useMemo, useState } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import {
  Copy,
  Eye,
  MoreHorizontal,
  Pencil,
  Trash2,
  Loader2,
  Database as DbIcon,
  ChevronLeft,
  ChevronRight,
} from 'lucide-react'
import { useApi, type RecordView } from '@/lib/api'
import { Button } from '@/components/ui/button'
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/components/ui/alert-dialog'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { Th, Td, TypeBadge, EmptyState, timeAgo, durableRetryWaitMs } from './shared'
import { cn } from '@/lib/utils'
import { toast } from 'sonner'

/* ═══════════════════════════════════════════════════════════════════════════
   Shared record-table building blocks — used by BOTH the Data Explorer
   (database.tsx) and the flat Keys view (keys.tsx): the key table itself,
   the kebab row actions, the view-detail dialog, the delete dialog (with
   the exact optimistic-echo + durable-retry flow ported from the old
   database.tsx), type filter chips, and the compact pager.
   ═══════════════════════════════════════════════════════════════════════════ */

export type SortKey = 'key' | 'type' | 'collection' | 'updatedAt'
export type SortDir = 'asc' | 'desc'

export const TYPE_FILTERS = ['all', 'string', 'number', 'boolean', 'array', 'object'] as const
export type TypeFilter = (typeof TYPE_FILTERS)[number]

/* ── Type filter chips (all/string/number/boolean/array/object) ── */
export function TypeFilterChips({
  value,
  onChange,
}: {
  value: TypeFilter
  onChange: (v: TypeFilter) => void
}) {
  return (
    <div className="flex flex-wrap items-center gap-1.5">
      {TYPE_FILTERS.map((t) => (
        <button
          key={t}
          onClick={() => onChange(t)}
          className={cn(
            'h-6 rounded-full border px-2.5 font-mono text-[10px] uppercase tracking-wide transition-colors',
            value === t
              ? 'border-emerald-400/40 bg-emerald-400/10 text-emerald-400'
              : 'border-zinc-800 text-zinc-500 hover:border-zinc-700 hover:text-zinc-300',
          )}
          aria-pressed={value === t}
        >
          {t}
        </button>
      ))}
    </div>
  )
}

/* ── Compact pager footer — rows X–Y of Z ── */
export function TablePager({
  page,
  pageCount,
  total,
  onPageChange,
}: {
  page: number
  pageCount: number
  total: number
  onPageChange: (p: number) => void
}) {
  const from = total === 0 ? 0 : (page - 1) * 25 + 1
  const to = Math.min(page * 25, total)
  return (
    <div className="flex items-center justify-between gap-3 border-t border-zinc-800 px-4 py-2">
      <span className="font-mono text-[11px] tabular text-zinc-500">
        rows {from}–{to} of {total}
      </span>
      <div className="flex items-center gap-1">
        <Button
          variant="outline"
          size="icon"
          className="size-7 border-zinc-800 bg-transparent"
          disabled={page <= 1}
          onClick={() => onPageChange(page - 1)}
          aria-label="Previous page"
        >
          <ChevronLeft className="size-3.5" />
        </Button>
        <span className="px-1 font-mono text-[11px] tabular text-zinc-500">
          {page}/{Math.max(pageCount, 1)}
        </span>
        <Button
          variant="outline"
          size="icon"
          className="size-7 border-zinc-800 bg-transparent"
          disabled={page >= pageCount}
          onClick={() => onPageChange(page + 1)}
          aria-label="Next page"
        >
          <ChevronRight className="size-3.5" />
        </Button>
      </div>
    </div>
  )
}

/** Client-side pagination (25/page) — resets whenever the row identity
 *  changes (new search / filter / collection). */
export function usePager(rowKey: string, total: number) {
  const pageCount = Math.max(1, Math.ceil(total / 25))
  const [page, setPage] = useState(1)
  const [lastKey, setLastKey] = useState(rowKey)
  if (rowKey !== lastKey) {
    setLastKey(rowKey)
    if (page !== 1) setPage(1)
  }
  const safePage = Math.min(page, pageCount)
  return { page: safePage, pageCount, setPage }
}

/* ── Sort helpers ── */
export function sortRecords(records: RecordView[], sortKey: SortKey, sortDir: SortDir): RecordView[] {
  const sorted = [...records]
  sorted.sort((a, b) => {
    let av: string | number
    let bv: string | number
    switch (sortKey) {
      case 'key':
        av = a.key
        bv = b.key
        break
      case 'type':
        av = a.valueType
        bv = b.valueType
        break
      case 'collection':
        av = a.collection
        bv = b.collection
        break
      case 'updatedAt':
      default:
        av = new Date(a.updatedAt).getTime()
        bv = new Date(b.updatedAt).getTime()
        break
    }
    const cmp = av < bv ? -1 : av > bv ? 1 : 0
    return sortDir === 'asc' ? cmp : -cmp
  })
  return sorted
}

/* ── The key table ── */
export function RecordTable({
  records,
  showCollection,
  sortKey,
  sortDir,
  onToggleSort,
  onView,
  onEdit,
  onDelete,
}: {
  records: RecordView[]
  showCollection: boolean
  sortKey: SortKey
  sortDir: SortDir
  onToggleSort: (key: SortKey) => void
  onView: (r: RecordView) => void
  onEdit: (r: RecordView) => void
  onDelete: (r: RecordView) => void
}) {
  return (
    <div className="max-h-[calc(100vh-19rem)] overflow-auto scroll-slim overscroll-contain">
      <table className="w-full border-collapse">
        <thead className="sticky top-0 z-10 bg-[#0c0c0f]">
          <tr className="border-b border-zinc-800">
            <SortableTh label="Key" col="key" sortKey={sortKey} sortDir={sortDir} onToggleSort={onToggleSort} className="w-[22%] min-w-40" />
            <th className="h-9 px-3 text-left align-middle text-[11px] font-medium uppercase tracking-wider text-zinc-500">
              Value
            </th>
            <SortableTh label="Type" col="type" sortKey={sortKey} sortDir={sortDir} onToggleSort={onToggleSort} className="w-24" />
            {showCollection && (
              <SortableTh label="Collection" col="collection" sortKey={sortKey} sortDir={sortDir} onToggleSort={onToggleSort} className="w-32 hidden lg:table-cell" />
            )}
            <SortableTh label="Updated" col="updatedAt" sortKey={sortKey} sortDir={sortDir} onToggleSort={onToggleSort} className="w-24 hidden sm:table-cell" />
            <th className="h-9 w-10 px-3 align-middle text-[11px] font-medium uppercase tracking-wider text-zinc-500" aria-label="Row actions" />
          </tr>
        </thead>
        <tbody>
          {records.map((r) => (
            <tr
              key={`${r.collection}-${r.key}`}
              onClick={() => onView(r)}
              className="group cursor-pointer border-b border-zinc-800/60 transition-colors hover:bg-zinc-900/50"
            >
              <Td className="max-w-0 truncate font-mono text-[13px] font-medium text-zinc-200">
                {r.key}
              </Td>
              <Td className="max-w-0 truncate">
                <ValueCell value={r.value} type={r.valueType} />
              </Td>
              <Td>
                <TypeBadge type={r.valueType} />
              </Td>
              {showCollection && (
                <Td className="hidden lg:table-cell">
                  <span className="font-mono text-[12px] text-zinc-500">{r.collection}</span>
                </Td>
              )}
              <Td className="hidden sm:table-cell font-mono text-[12px] tabular text-zinc-500">
                {timeAgo(r.updatedAt)}
              </Td>
              <Td className="text-right">
                <RowActions record={r} onView={onView} onEdit={onEdit} onDelete={onDelete} />
              </Td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  )
}

function SortableTh({
  label,
  col,
  sortKey,
  sortDir,
  onToggleSort,
  className,
}: {
  label: string
  col: SortKey
  sortKey: SortKey
  sortDir: SortDir
  onToggleSort: (key: SortKey) => void
  className?: string
}) {
  const active = sortKey === col
  return (
    <th
      className={cn('h-9 cursor-pointer select-none px-3 text-left align-middle', className)}
    >
      <button
        onClick={() => onToggleSort(col)}
        className="inline-flex items-center gap-1 text-[11px] font-medium uppercase tracking-wider transition-colors hover:text-zinc-300"
        aria-label={`Sort by ${label}`}
      >
        <span className={active ? 'text-zinc-300' : 'text-zinc-500'}>{label}</span>
        <span className={cn('text-[9px] leading-none', active ? 'text-emerald-400' : 'text-zinc-600')} aria-hidden="true">
          {active ? (sortDir === 'asc' ? '▲' : '▼') : '↕'}
        </span>
      </button>
    </th>
  )
}

/* ── Row kebab menu — View / Edit / Copy key / Copy value / Delete ── */
function RowActions({
  record,
  onView,
  onEdit,
  onDelete,
}: {
  record: RecordView
  onView: (r: RecordView) => void
  onEdit: (r: RecordView) => void
  onDelete: (r: RecordView) => void
}) {
  async function copy(text: string, msg: string) {
    try {
      await navigator.clipboard.writeText(text)
      toast.success(msg)
    } catch {
      toast.error('Clipboard unavailable')
    }
  }
  const valueText = typeof record.value === 'string' ? record.value : JSON.stringify(record.value, null, 2)
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <button
          onClick={(e) => e.stopPropagation()}
          className="grid size-7 place-items-center rounded-md text-zinc-500 opacity-60 transition-colors hover:bg-zinc-800/60 hover:text-zinc-200 group-hover:opacity-100"
          aria-label={`Row actions for ${record.key}`}
        >
          <MoreHorizontal className="size-4" />
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-44 border-zinc-800 bg-[#101013]">
        <DropdownMenuItem onSelect={() => onView(record)} className="text-zinc-300 focus:bg-zinc-800/60 focus:text-zinc-50">
          <Eye className="size-4" /> View
        </DropdownMenuItem>
        <DropdownMenuItem onSelect={() => onEdit(record)} className="text-zinc-300 focus:bg-zinc-800/60 focus:text-zinc-50">
          <Pencil className="size-4" /> Edit
        </DropdownMenuItem>
        <DropdownMenuItem
          onSelect={() => void copy(record.key, 'Key copied')}
          className="text-zinc-300 focus:bg-zinc-800/60 focus:text-zinc-50"
        >
          <Copy className="size-4" /> Copy key
        </DropdownMenuItem>
        <DropdownMenuItem
          onSelect={() => void copy(valueText, 'Value copied')}
          className="text-zinc-300 focus:bg-zinc-800/60 focus:text-zinc-50"
        >
          <Copy className="size-4" /> Copy value
        </DropdownMenuItem>
        <DropdownMenuSeparator className="bg-zinc-800" />
        <DropdownMenuItem
          onSelect={() => onDelete(record)}
          className="text-red-400 focus:bg-red-500/10 focus:text-red-300"
        >
          <Trash2 className="size-4" /> Delete
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

/* ── Truncated value cell ── */
function ValueCell({ value, type }: { value: unknown; type: string }) {
  let text: string
  let cls: string
  if (type === 'string') {
    text = String(value)
    cls = 'text-zinc-300'
  } else if (type === 'number') {
    text = String(value)
    cls = 'text-amber-400'
  } else if (type === 'boolean') {
    text = String(value)
    cls = 'text-fuchsia-400'
  } else {
    text = JSON.stringify(value)
    cls = 'text-zinc-500'
  }
  return <span className={cn('font-mono text-[13px]', cls)}>{text.length > 96 ? text.slice(0, 96) + '…' : text}</span>
}

/* ── View detail dialog ── */
export function ViewRecordDialog({
  record,
  onOpenChange,
}: {
  record: RecordView | null
  onOpenChange: (v: boolean) => void
}) {
  async function copyValue() {
    if (!record) return
    const text = typeof record.value === 'string' ? record.value : JSON.stringify(record.value, null, 2)
    try {
      await navigator.clipboard.writeText(text)
      toast.success('Value copied')
    } catch {
      toast.error('Clipboard unavailable')
    }
  }
  const pretty = useMemo(() => {
    if (!record) return ''
    if (record.valueType === 'object' || record.valueType === 'array') {
      return JSON.stringify(record.value, null, 2)
    }
    return String(record.value)
  }, [record])
  return (
    <Dialog open={!!record} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-lg border-zinc-800 bg-[#101013] sm:max-w-lg">
        {record && (
          <>
            <DialogHeader>
              <DialogTitle className="font-mono text-sm text-zinc-100">{record.key}</DialogTitle>
              <DialogDescription className="flex flex-wrap items-center gap-2 font-mono text-[11px] text-zinc-500">
                <TypeBadge type={record.valueType} />
                <span>{record.collection}</span>
                <span>· updated {timeAgo(record.updatedAt)}</span>
              </DialogDescription>
            </DialogHeader>
            <div className="panel-sub max-h-80 overflow-auto scroll-slim p-3">
              <pre className="whitespace-pre-wrap break-all font-mono text-[12px] leading-relaxed text-zinc-300">
                {pretty}
              </pre>
            </div>
            <div className="flex justify-end gap-2">
              <Button
                variant="outline"
                size="sm"
                className="border-zinc-800 bg-transparent text-zinc-300 hover:bg-zinc-800/40"
                onClick={() => void copyValue()}
              >
                <Copy className="size-3.5" /> Copy value
              </Button>
            </div>
          </>
        )}
      </DialogContent>
    </Dialog>
  )
}

/* ── Delete flow — EXACT port of the old database.tsx confirmDelete:
   optimistic echo (row vanishes instantly) → DELETE with durable:false
   retries at 2s/4s/6s (throttle-hint aware) → rollback + error toast on
   failure. Nothing simplified. ── */
export function useRecordDelete() {
  const api = useApi()
  const qc = useQueryClient()
  const [deleteTarget, setDeleteTarget] = useState<RecordView | null>(null)
  const [deleting, setDeleting] = useState(false)

  const confirmDelete = useCallback(async () => {
    // snapshot target from state at call time
    const target = deleteTarget
    if (!target) return
    setDeleting(true)
    // V6 optimistic echo — the row disappears instantly; rollback on failure.
    const before = qc.getQueryData<{ records: RecordView[] }>(['records'])
    if (before) {
      const next = before.records.filter((r) => !(r.key === target.key && r.collection === target.collection))
      qc.setQueryData(['records'], { records: next, count: next.length }, { updatedAt: Date.now() })
    }
    try {
      const url = `/api/dashboard/records/${encodeURIComponent(target.key)}?collection=${encodeURIComponent(target.collection)}`
      let res = await api<{ deleted?: boolean; durable?: boolean; throttle?: { retryAfterSecs?: number } }>(url, { method: 'DELETE' })
      // durable:false = the Telegram pin hasn't landed yet (throttle window
      // / chain race). The server now waits out short windows itself, so
      // re-try the idempotent delete with SHORT escalating waits (2s/4s/6s
      // ≈ 12s total). The old 12s×4 cadence (48s+ of sleeping) WAS the
      // ">60s delete" UX. Each attempt also spreads the tombstone to the
      // instance it lands on.
      const retryWaits = [2000, 4000, 6000]
      for (let i = 0; res.durable === false && i < retryWaits.length; i++) {
        // throttle-hint-aware backoff (see durableRetryWaitMs): a blind retry
        // into a live Telegram window re-violates and extends it.
        await new Promise((r) => setTimeout(r, durableRetryWaitMs(retryWaits[i], res)))
        try {
          res = await api<{ deleted?: boolean; durable?: boolean; throttle?: { retryAfterSecs?: number } }>(url, { method: 'DELETE' })
        } catch {
          break
        }
      }
      if (res.durable === false) {
        toast.warning(`Deleted ${target.key} locally — sync pending`, {
          description: 'The delete will propagate to the Telegram backup automatically.',
        })
      } else {
        toast.success(`Deleted ${target.key}`)
      }
      setDeleteTarget(null)
      qc.invalidateQueries({ queryKey: ['stats'] })
      qc.invalidateQueries({ queryKey: ['logs'] })
      qc.invalidateQueries({ queryKey: ['collections'] })
    } catch (err) {
      // Rollback the optimistic echo.
      if (before) qc.setQueryData(['records'], before, { updatedAt: Date.now() })
      toast.error(err instanceof Error ? err.message : 'Delete failed')
    } finally {
      setDeleting(false)
    }
  }, [deleteTarget, api, qc])

  return { deleteTarget, setDeleteTarget, deleting, confirmDelete }
}

export function DeleteRecordDialog({
  target,
  deleting,
  onConfirm,
  onClose,
}: {
  target: RecordView | null
  deleting: boolean
  onConfirm: () => void
  onClose: () => void
}) {
  return (
    <AlertDialog open={!!target} onOpenChange={(v) => !v && onClose()}>
      <AlertDialogContent className="border-zinc-800 bg-[#101013]">
        <AlertDialogHeader>
          <AlertDialogTitle className="text-zinc-100">Delete "{target?.key}"?</AlertDialogTitle>
          <AlertDialogDescription className="text-zinc-500">
            This permanently removes the record and deletes its Telegram backup message. This action
            cannot be undone.
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel disabled={deleting} className="border-zinc-800 bg-transparent text-zinc-300 hover:bg-zinc-800/40">
            Cancel
          </AlertDialogCancel>
          <AlertDialogAction
            onClick={onConfirm}
            disabled={deleting}
            className="bg-red-500 text-white hover:bg-red-600"
          >
            {deleting ? <Loader2 className="size-4 animate-spin" /> : null}
            Delete
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  )
}

/* ── Shared empty state for both key tables ── */
export function RecordsEmptyState({
  onCreate,
  hasSearch,
}: {
  onCreate: () => void
  hasSearch: boolean
}) {
  return (
    <EmptyState
      icon={<DbIcon className="size-5" />}
      title={hasSearch ? 'No matches' : 'No keys yet'}
      hint={hasSearch ? 'Try a different search term or filter.' : 'Create your first key-value record to get started.'}
      action={
        !hasSearch && (
          <Button size="sm" onClick={onCreate} className="bg-emerald-500 text-emerald-950 hover:bg-emerald-400">
            New key
          </Button>
        )
      }
    />
  )
}
