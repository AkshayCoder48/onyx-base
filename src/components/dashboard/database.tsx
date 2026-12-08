'use client'

import { useEffect, useMemo, useRef, useState } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import {
  Search,
  Plus,
  Download,
  Loader2,
  RefreshCw,
  FolderPlus,
  Trash2,
  Database as DbIcon,
} from 'lucide-react'
import { useApi, type RecordView, type CollectionView } from '@/lib/api'
import { useOnyxBase } from '@/lib/store'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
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
import { PageHeader } from './shell'
import { PanelHeader, EmptyState, timeAgo, durableRetryWaitMs } from './shared'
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
import { toast } from 'sonner'

/* ═══════════════════════════════════════════════════════════════════════════
   Data Explorer — the primary work surface. Two panes:
     LEFT  (w-56): collection rail — search, list (name + count, created on
            hover), new-collection dialog + delete w/ confirm (default
            collection protected). Hidden on mobile (toolbar Select then).
     RIGHT: key table for the active collection — search, type filter chips,
            count badge, kebab row actions, view/edit dialogs, optimistic
            delete with durable:false retries, client-side pagination.
   ONE base query (['records']) holds the full record set; collection /
   type / search filtering is pure client-side derivation.
   ═══════════════════════════════════════════════════════════════════════════ */

const PAGE_SIZE = 25

export function DatabaseView() {
  const api = useApi()
  const qc = useQueryClient()
  const apiKey = useOnyxBase((s) => s.apiKey)
  const activeCollection = useOnyxBase((s) => s.activeCollection)
  const setCollection = useOnyxBase((s) => s.setCollection)

  const [searchInput, setSearch] = useState('')
  // PERF (PRD §7 "debounced search"): the search filter JSON.stringifies
  // every held record on EVERY keystroke — at 10k+ records that froze the
  // tab on low-end devices. 150ms debounce: filtering runs at typing speed,
  // not keystroke speed.
  const [search, setSearchDebounced] = useState('')
  useEffect(() => {
    const t = setTimeout(() => setSearchDebounced(searchInput), 150)
    return () => clearTimeout(t)
  }, [searchInput])
  const [typeFilter, setTypeFilter] = useState<TypeFilter>('all')
  const [sortKey, setSortKey] = useState<SortKey>('updatedAt')
  const [sortDir, setSortDir] = useState<SortDir>('desc')
  const [dialogOpen, setDialogOpen] = useState(false)
  const [editing, setEditing] = useState<RecordView | null>(null)
  const [viewTarget, setViewTarget] = useState<RecordView | null>(null)
  const searchRef = useRef<HTMLInputElement>(null)

  // V7 IGNIS: one base query; the cache is hydrated from localStorage before
  // first paint (lib/v7/boot.ts) so this renders instantly.
  const { data, isLoading, isFetching, refetch } = useQuery({
    queryKey: ['records'],
    queryFn: () => api<{ records: RecordView[] }>(`/api/dashboard/records`),
  })
  const { data: collData } = useQuery({
    queryKey: ['collections'],
    queryFn: () => api<{ collections: CollectionView[] }>('/api/dashboard/collections'),
  })
  const collections = collData?.collections ?? []

  // "/" focuses the search box (the kbd-hint chip is honest).
  useEffect(() => {
    function onKey(e: KeyboardEvent) {
      if (e.key !== '/' || e.metaKey || e.ctrlKey || e.altKey) return
      const tag = (e.target as HTMLElement | null)?.tagName
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return
      e.preventDefault()
      searchRef.current?.focus()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [])

  const rawRecords = useMemo(() => {
    let list = data?.records ?? []
    if (activeCollection !== 'all') {
      list = list.filter((r) => r.collection === activeCollection)
    }
    if (typeFilter !== 'all') {
      list = list.filter((r) => r.valueType === typeFilter)
    }
    const q = search.trim().toLowerCase()
    if (q) {
      // Key matches are cheap; value matches stringify — only pay for rows
      // that did NOT match on key, and only while a query is active.
      list = list.filter((r) => {
        if (r.key.toLowerCase().includes(q)) return true
        try {
          return JSON.stringify(r.value).toLowerCase().includes(q)
        } catch {
          return false
        }
      })
    }
    return list
  }, [data, activeCollection, typeFilter, search])

  const records = useMemo(() => sortRecords(rawRecords, sortKey, sortDir), [rawRecords, sortKey, sortDir])

  const pagerKey = `${activeCollection}:${search}:${typeFilter}:${sortKey}:${sortDir}:${records.length}`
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

  /* Export — FIXED: the old window.open() fired without the Bearer header
     and 401'd. Now fetch with auth → blob → objectURL download. */
  async function exportDb() {
    if (!apiKey) return
    const url =
      activeCollection === 'all'
        ? '/api/dashboard/export'
        : `/api/dashboard/export?collection=${encodeURIComponent(activeCollection)}`
    try {
      const res = await fetch(url, { headers: { Authorization: `Bearer ${apiKey}` } })
      if (!res.ok) throw new Error(`Export failed (${res.status})`)
      const blob = await res.blob()
      const objUrl = URL.createObjectURL(blob)
      const a = document.createElement('a')
      a.href = objUrl
      a.download = `onyxbase-export-${new Date().toISOString().slice(0, 10)}.json`
      document.body.appendChild(a)
      a.click()
      a.remove()
      URL.revokeObjectURL(objUrl)
      toast.success(activeCollection === 'all' ? 'Database exported' : `Collection "${activeCollection}" exported`)
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Export failed')
    }
  }

  return (
    <div>
      <PageHeader
        title="Data Explorer"
        description="Browse, edit, and manage your key-value records. Every write mirrors to Telegram."
        actions={
          <>
            <Button variant="outline" size="sm" onClick={() => refetch()} title="Refresh" className="h-8 border-zinc-800 bg-transparent text-zinc-300 hover:bg-zinc-800/40 hover:text-zinc-100">
              <RefreshCw className={cn('size-3.5', isFetching && 'animate-spin')} />
              <span className="hidden sm:inline">Refresh</span>
            </Button>
            <Button variant="outline" size="sm" onClick={() => void exportDb()} className="h-8 border-zinc-800 bg-transparent text-zinc-300 hover:bg-zinc-800/40 hover:text-zinc-100">
              <Download className="size-3.5" /> <span className="hidden sm:inline">Export</span>
            </Button>
            <Button size="sm" onClick={openCreate} className="h-8 bg-emerald-500 text-emerald-950 hover:bg-emerald-400">
              <Plus className="size-3.5" /> <span className="hidden sm:inline">New key</span>
              <span className="sm:hidden">New</span>
            </Button>
          </>
        }
      />

      <div className="flex items-start gap-3">
        {/* ── LEFT: collection rail ── */}
        <CollectionRail />

        {/* ── RIGHT: key table ── */}
        <div className="panel min-w-0 flex-1">
          {/* Toolbar */}
          <div className="flex flex-col gap-2 border-b border-zinc-800 px-3 py-2.5 lg:flex-row lg:items-center">
            <div className="relative min-w-0 flex-1">
              <Search className="pointer-events-none absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-zinc-600" />
              <input
                ref={searchRef}
                type="text"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder="Filter keys…"
                className="h-8 w-full rounded-md border border-zinc-800 bg-[#0c0c0f] pl-8 pr-9 font-mono text-[13px] text-zinc-200 placeholder:text-zinc-600 outline-none transition-colors focus:border-emerald-400/40"
              />
              <span className="kbd-hint absolute right-2 top-1/2 -translate-y-1/2">/</span>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <TypeFilterChips value={typeFilter} onChange={setTypeFilter} />
              {/* Mobile collection picker (rail is desktop-only) */}
              <Select value={activeCollection} onValueChange={setCollection}>
                <SelectTrigger className="h-8 w-full rounded-md border-zinc-800 bg-[#0c0c0f] font-mono text-[13px] md:hidden">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="all" className="font-mono text-[13px]">all collections</SelectItem>
                  {collections.map((c) => (
                    <SelectItem key={c.id} value={c.name} className="font-mono text-[13px]">
                      {c.name} <span className="text-zinc-600">({c.records})</span>
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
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
              icon={<DbIcon className="size-5" />}
              title={search || typeFilter !== 'all' ? 'No matches' : 'No keys in this table'}
              hint={search || typeFilter !== 'all' ? 'Try a different search term or filter.' : 'Create your first key here to get started.'}
              action={
                !search && typeFilter === 'all' && (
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
                showCollection={activeCollection === 'all'}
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

/* ═══════════════════════════════════════════════════════════════════════════
   Collection rail — list, search, new-collection dialog + delete with
   confirm. The create/delete logic is the EXACT port from collections.tsx
   (POST /api/dashboard/collections + durable:false retry loop).
   ═══════════════════════════════════════════════════════════════════════════ */

function CollectionRail() {
  const api = useApi()
  const qc = useQueryClient()
  const activeCollection = useOnyxBase((s) => s.activeCollection)
  const setCollection = useOnyxBase((s) => s.setCollection)

  const [railSearch, setRailSearch] = useState('')
  const [createOpen, setCreateOpen] = useState(false)
  const [newName, setNewName] = useState('')
  const [creating, setCreating] = useState(false)
  const [deleteTarget, setDeleteTarget] = useState<CollectionView | null>(null)
  const [deleting, setDeleting] = useState(false)

  const { data } = useQuery({
    queryKey: ['collections'],
    queryFn: () => api<{ collections: CollectionView[] }>('/api/dashboard/collections'),
  })
  const collections = data?.collections ?? []
  const totalRecords = collections.reduce((a, c) => a + c.records, 0)

  const filtered = railSearch.trim()
    ? collections.filter((c) => c.name.toLowerCase().includes(railSearch.trim().toLowerCase()))
    : collections

  async function create() {
    if (!newName.trim()) return
    setCreating(true)
    try {
      // durable-aware create: durable:false means the Telegram pin hasn't
      // landed (throttle window / chain race) — the entry would VANISH on
      // the post-create refetch. Retry the idempotent create with escalating
      // waits (throttle-hint-aware — see durableRetryWaitMs).
      const retryWaits = [2000, 4000, 6000]
      let res = await api<{ durable?: boolean; throttle?: { retryAfterSecs?: number } }>('/api/dashboard/collections', {
        method: 'POST',
        body: JSON.stringify({ name: newName.trim() }),
      })
      for (let i = 0; res.durable === false && i < retryWaits.length; i++) {
        await new Promise((r) => setTimeout(r, durableRetryWaitMs(retryWaits[i], res)))
        try {
          res = await api<{ durable?: boolean }>('/api/dashboard/collections', {
            method: 'POST',
            body: JSON.stringify({ name: newName.trim() }),
          })
        } catch {
          break
        }
      }
      if (res.durable === false) {
        toast.warning(`Collection "${newName.trim()}" created locally — sync pending`, {
          description: 'It will propagate to the Telegram backup automatically.',
        })
      } else {
        toast.success(`Collection "${newName.trim()}" created`)
      }
      setCollection(newName.trim())
      setNewName('')
      setCreateOpen(false)
      qc.invalidateQueries({ queryKey: ['collections'] })
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Create failed')
    } finally {
      setCreating(false)
    }
  }

  async function confirmDelete() {
    if (!deleteTarget) return
    setDeleting(true)
    try {
      const url = `/api/dashboard/collections/${encodeURIComponent(deleteTarget.name)}`
      let res = await api<{ durable?: boolean; throttle?: { retryAfterSecs?: number } }>(url, { method: 'DELETE' })
      const retryWaits = [2000, 4000, 6000]
      for (let i = 0; res.durable === false && i < retryWaits.length; i++) {
        await new Promise((r) => setTimeout(r, durableRetryWaitMs(retryWaits[i], res)))
        try {
          res = await api<{ durable?: boolean }>(url, { method: 'DELETE' })
        } catch {
          break
        }
      }
      if (res.durable === false) {
        toast.warning(`Deleted "${deleteTarget.name}" locally — sync pending`, {
          description: 'The delete will propagate to the Telegram backup automatically.',
        })
      } else {
        toast.success(`Deleted collection "${deleteTarget.name}"`)
      }
      setDeleteTarget(null)
      qc.invalidateQueries({ queryKey: ['collections'] })
      qc.invalidateQueries({ queryKey: ['records'] })
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Delete failed')
    } finally {
      setDeleting(false)
    }
  }

  return (
    <aside className="panel hidden w-56 shrink-0 self-start md:block">
      <PanelHeader
        title="Tables"
        actions={
          <button
            onClick={() => setCreateOpen(true)}
            className="grid size-6 place-items-center rounded-md text-zinc-500 hover:bg-zinc-800/40 hover:text-emerald-400"
            title="New table"
            aria-label="New table"
          >
            <FolderPlus className="size-3.5" />
          </button>
        }
      />
      <div className="border-b border-zinc-800 p-2">
        <div className="relative">
          <Search className="pointer-events-none absolute left-2 top-1/2 size-3 -translate-y-1/2 text-zinc-600" />
          <input
            type="text"
            value={railSearch}
            onChange={(e) => setRailSearch(e.target.value)}
            placeholder="Search tables"
            className="h-7 w-full rounded-md border border-zinc-800 bg-[#0c0c0f] pl-7 pr-2 font-mono text-[12px] text-zinc-200 placeholder:text-zinc-600 outline-none transition-colors focus:border-emerald-400/40"
          />
        </div>
      </div>
      <div className="max-h-[calc(100vh-19rem)] overflow-y-auto scroll-slim py-1">
        {/* All-collections pseudo entry */}
        <button
          onClick={() => setCollection('all')}
          className={cn(
            'relative flex w-full items-center gap-2 px-3 py-1.5 text-left transition-colors',
            activeCollection === 'all'
              ? 'bg-zinc-800/60 text-zinc-50'
              : 'text-zinc-400 hover:bg-zinc-800/40 hover:text-zinc-200',
          )}
        >
          {activeCollection === 'all' && <span className="absolute inset-y-[4px] left-0 w-0.5 rounded-full bg-emerald-400" aria-hidden="true" />}
          <DbIcon className="size-3.5 shrink-0 text-zinc-600" />
          <span className="min-w-0 flex-1 truncate font-mono text-[12.5px]">all collections</span>
          <span className="shrink-0 font-mono text-[11px] tabular text-zinc-600">{totalRecords}</span>
        </button>
        {filtered.map((c) => {
          const active = activeCollection === c.name
          return (
            <div
              key={c.id}
              className={cn(
                'group relative flex w-full items-center gap-2 px-3 py-1.5 transition-colors',
                active ? 'bg-zinc-800/60 text-zinc-50' : 'text-zinc-400 hover:bg-zinc-800/40',
              )}
              title={`created ${timeAgo(c.createdAt)}`}
            >
              {active && <span className="absolute inset-y-[4px] left-0 w-0.5 rounded-full bg-emerald-400" aria-hidden="true" />}
              <button
                onClick={() => setCollection(c.name)}
                className="flex min-w-0 flex-1 items-center gap-2 text-left"
                aria-current={active ? 'true' : undefined}
              >
                <span className="min-w-0 flex-1 truncate font-mono text-[12.5px]">{c.name}</span>
                <span className="shrink-0 font-mono text-[11px] tabular text-zinc-600">{c.records}</span>
              </button>
              {/* default collection is protected */}
              {c.name !== 'default' && (
                <button
                  onClick={() => setDeleteTarget(c)}
                  className="hidden shrink-0 text-zinc-600 hover:text-red-400 group-hover:block"
                  title={`Delete "${c.name}"`}
                  aria-label={`Delete table ${c.name}`}
                >
                  <Trash2 className="size-3" />
                </button>
              )}
            </div>
          )
        })}
        {filtered.length === 0 && (
          <p className="px-3 py-3 font-mono text-[11px] text-zinc-600">no matches</p>
        )}
      </div>

      {/* New collection dialog — same validation as collections.tsx */}
      <Dialog open={createOpen} onOpenChange={setCreateOpen}>
        <DialogContent className="max-w-sm border-zinc-800 bg-[#101013]">
          <DialogHeader>
            <DialogTitle className="text-zinc-100">New collection</DialogTitle>
            <DialogDescription className="text-zinc-500">Collections namespace your keys.</DialogDescription>
          </DialogHeader>
          <Input
            value={newName}
            onChange={(e) => setNewName(e.target.value)}
            placeholder="cache"
            className="h-9 border-zinc-800 bg-[#0c0c0f] font-mono text-[13px] text-zinc-200"
            onKeyDown={(e) => e.key === 'Enter' && create()}
            autoFocus
          />
          <DialogFooter>
            <Button variant="ghost" onClick={() => setCreateOpen(false)} className="text-zinc-400 hover:text-zinc-100 hover:bg-zinc-800/40">
              Cancel
            </Button>
            <Button onClick={create} disabled={creating || !newName.trim()} className="bg-emerald-500 text-emerald-950 hover:bg-emerald-400">
              {creating ? <Loader2 className="size-4 animate-spin" /> : <Plus className="size-4" />} Create
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Delete collection confirm (default protected, never offered) */}
      <AlertDialog open={!!deleteTarget} onOpenChange={(v) => !v && setDeleteTarget(null)}>
        <AlertDialogContent className="border-zinc-800 bg-[#101013]">
          <AlertDialogHeader>
            <AlertDialogTitle className="text-zinc-100">Delete "{deleteTarget?.name}"?</AlertDialogTitle>
            <AlertDialogDescription className="text-zinc-500">
              This removes the collection and all {deleteTarget?.records} record{deleteTarget?.records === 1 ? '' : 's'} inside it. Cannot be undone.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={deleting} className="border-zinc-800 bg-transparent text-zinc-300 hover:bg-zinc-800/40">
              Cancel
            </AlertDialogCancel>
            <AlertDialogAction onClick={() => void confirmDelete()} disabled={deleting} className="bg-red-500 text-white hover:bg-red-600">
              {deleting ? <Loader2 className="size-4 animate-spin" /> : null} Delete
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </aside>
  )
}
