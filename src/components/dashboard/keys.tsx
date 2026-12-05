'use client'

import { useMemo, useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { Search, Plus, Loader2, KeyRound, RefreshCw } from 'lucide-react'
import { useApi, type RecordView, type CollectionView } from '@/lib/api'
import { Button } from '@/components/ui/button'
import { PageHeader } from './shell'
import { EmptyState } from './shared'
import { RecordDialog } from './record-dialog'
import {
  RecordTable,
  ViewRecordDialog,
  useRecordDelete,
  DeleteRecordDialog,
  TypeFilterChips,
  TablePager,
  usePager,
  sortRecords,
  type SortKey,
  type SortDir,
  type TypeFilter,
} from './record-table'
import { cn } from '@/lib/utils'

/* ═══════════════════════════════════════════════════════════════════════════
   Keys — the flat view across ALL collections. Same ['records'] query as the
   Data Explorer (no collection scoping), same editor dialog, same delete
   flow; adds an always-on Collection column + collection filter chips.
   ═══════════════════════════════════════════════════════════════════════════ */

const PAGE_SIZE = 25

export function KeysView() {
  const api = useApi()
  const [search, setSearch] = useState('')
  const [typeFilter, setTypeFilter] = useState<TypeFilter>('all')
  const [collectionFilter, setCollectionFilter] = useState<string>('all')
  const [sortKey, setSortKey] = useState<SortKey>('updatedAt')
  const [sortDir, setSortDir] = useState<SortDir>('desc')
  const [dialogOpen, setDialogOpen] = useState(false)
  const [editing, setEditing] = useState<RecordView | null>(null)
  const [viewTarget, setViewTarget] = useState<RecordView | null>(null)

  const { data, isLoading, isFetching, refetch } = useQuery({
    queryKey: ['records'],
    queryFn: () => api<{ records: RecordView[] }>(`/api/dashboard/records`),
  })
  const { data: collData } = useQuery({
    queryKey: ['collections'],
    queryFn: () => api<{ collections: CollectionView[] }>('/api/dashboard/collections'),
  })
  const collections = collData?.collections ?? []

  const rawRecords = useMemo(() => {
    let list = data?.records ?? []
    if (collectionFilter !== 'all') {
      list = list.filter((r) => r.collection === collectionFilter)
    }
    if (typeFilter !== 'all') {
      list = list.filter((r) => r.valueType === typeFilter)
    }
    const q = search.trim().toLowerCase()
    if (q) {
      list = list.filter(
        (r) => r.key.toLowerCase().includes(q) || JSON.stringify(r.value).toLowerCase().includes(q),
      )
    }
    return list
  }, [data, collectionFilter, typeFilter, search])

  const records = useMemo(() => sortRecords(rawRecords, sortKey, sortDir), [rawRecords, sortKey, sortDir])

  const pagerKey = `${collectionFilter}:${search}:${typeFilter}:${sortKey}:${sortDir}:${records.length}`
  const { page, pageCount, setPage } = usePager(pagerKey, records.length)
  const paged = useMemo(() => records.slice((page - 1) * PAGE_SIZE, page * PAGE_SIZE), [records, page])

  function toggleSort(key: SortKey) {
    if (sortKey === key) {
      setSortDir((d) => (d === 'asc' ? 'desc' : 'asc'))
    } else {
      setSortKey(key)
      setSortDir(key === 'updatedAt' ? 'desc' : 'asc')
    }
  }

  const openCreate = () => {
    setEditing(null)
    setDialogOpen(true)
  }
  const openEdit = (r: RecordView) => {
    setEditing(r)
    setDialogOpen(true)
  }
  const { deleteTarget, setDeleteTarget, deleting, confirmDelete } = useRecordDelete()

  return (
    <div>
      <PageHeader
        title="Keys"
        description="Every key across all of your collections, in one flat table."
        actions={
          <>
            <Button variant="outline" size="sm" onClick={() => refetch()} title="Refresh" className="h-8 border-zinc-800 bg-transparent text-zinc-300 hover:bg-zinc-800/40 hover:text-zinc-100">
              <RefreshCw className={cn('size-3.5', isFetching && 'animate-spin')} />
              <span className="hidden sm:inline">Refresh</span>
            </Button>
            <Button size="sm" onClick={openCreate} className="h-8 bg-emerald-500 text-emerald-950 hover:bg-emerald-400">
              <Plus className="size-3.5" /> <span className="hidden sm:inline">New key</span>
              <span className="sm:hidden">New</span>
            </Button>
          </>
        }
      />

      <div className="panel">
        {/* Toolbar: search + type chips + collection chips + count */}
        <div className="flex flex-col gap-2 border-b border-zinc-800 px-3 py-2.5 lg:flex-row lg:items-center">
          <div className="relative min-w-0 flex-1">
            <Search className="pointer-events-none absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-zinc-600" />
            <input
              type="text"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Filter keys and values…"
              className="h-8 w-full rounded-md border border-zinc-800 bg-[#0c0c0f] pl-8 pr-3 font-mono text-[13px] text-zinc-200 placeholder:text-zinc-600 outline-none transition-colors focus:border-emerald-400/40"
            />
          </div>
          <div className="flex flex-wrap items-center gap-1.5">
            <TypeFilterChips value={typeFilter} onChange={setTypeFilter} />
            {/* Collection filter chips */}
            <span className="mx-0.5 hidden h-4 w-px bg-zinc-800 sm:block" aria-hidden="true" />
            {collections.map((c) => {
              const active = collectionFilter === c.name
              return (
                <button
                  key={c.id}
                  onClick={() => setCollectionFilter(active ? 'all' : c.name)}
                  className={cn(
                    'h-6 rounded-full border px-2.5 font-mono text-[10px] transition-colors',
                    active
                      ? 'border-emerald-400/40 bg-emerald-400/10 text-emerald-400'
                      : 'border-zinc-800 text-zinc-500 hover:border-zinc-700 hover:text-zinc-300',
                  )}
                  aria-pressed={active}
                >
                  {c.name}
                </button>
              )
            })}
            <span className="shrink-0 rounded border border-zinc-800 bg-zinc-900/60 px-2 py-0.5 font-mono text-[10px] uppercase tracking-wide text-zinc-500">
              {records.length} keys
            </span>
          </div>
        </div>

        {isLoading ? (
          <div className="grid place-items-center py-16">
            <Loader2 className="size-5 animate-spin text-emerald-500" />
          </div>
        ) : records.length === 0 ? (
          <EmptyState
            icon={<KeyRound className="size-5" />}
            title={search || typeFilter !== 'all' || collectionFilter !== 'all' ? 'No matches' : 'No keys yet'}
            hint={
              search || typeFilter !== 'all' || collectionFilter !== 'all'
                ? 'Try a different search term or filter.'
                : 'Create your first key-value record to get started.'
            }
            action={
              !search && typeFilter === 'all' && collectionFilter === 'all' && (
                <Button size="sm" onClick={openCreate} className="bg-emerald-500 text-emerald-950 hover:bg-emerald-400">
                  <Plus className="size-3.5" /> New key
                </Button>
              )
            }
          />
        ) : (
          <>
            <RecordTable
              records={paged}
              showCollection
              sortKey={sortKey}
              sortDir={sortDir}
              onToggleSort={toggleSort}
              onView={setViewTarget}
              onEdit={openEdit}
              onDelete={setDeleteTarget}
            />
            <TablePager page={page} pageCount={pageCount} total={records.length} onPageChange={setPage} />
          </>
        )}
      </div>

      {/* Value editor (create / edit) */}
      <RecordDialog open={dialogOpen} onOpenChange={setDialogOpen} record={editing} />
      {/* View detail */}
      <ViewRecordDialog record={viewTarget} onOpenChange={(v) => !v && setViewTarget(null)} />
      {/* Delete confirm (optimistic + durable retry) */}
      <DeleteRecordDialog target={deleteTarget} deleting={deleting} onConfirm={() => void confirmDelete()} onClose={() => setDeleteTarget(null)} />
    </div>
  )
}
