'use client'

import { useMemo, useState } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { FolderTree, Plus, Trash2, Loader2, FolderPlus, Search, Table2 } from 'lucide-react'
import { useApi, type CollectionView } from '@/lib/api'
import { useOnyxBase } from '@/lib/store'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogFooter, DialogDescription } from '@/components/ui/dialog'
import { AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle } from '@/components/ui/alert-dialog'
import { PageHeader } from './shell'
import { Th, Td, EmptyState, timeAgo, durableRetryWaitMs } from './shared'
import { toast } from 'sonner'

/* ═══════════════════════════════════════════════════════════════════════════
   Collections — same data logic as before (GET/POST/DELETE
   /api/dashboard/collections + durable:false retry loops + default
   collection protection), restyled as a dense panel table:
   Name (mono) | Keys | Created | Actions (open explorer / delete).
   ═══════════════════════════════════════════════════════════════════════════ */

export function CollectionsView() {
  const api = useApi()
  const qc = useQueryClient()
  const setView = useOnyxBase((s) => s.setView)
  const setCollection = useOnyxBase((s) => s.setCollection)

  const [search, setSearch] = useState('')
  const [createOpen, setCreateOpen] = useState(false)
  const [newName, setNewName] = useState('')
  const [creating, setCreating] = useState(false)
  const [deleteTarget, setDeleteTarget] = useState<CollectionView | null>(null)
  const [deleting, setDeleting] = useState(false)

  const { data, isLoading } = useQuery({
    queryKey: ['collections'],
    queryFn: () => api<{ collections: CollectionView[] }>('/api/dashboard/collections'),
  })
  const collections = data?.collections ?? []

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase()
    if (!q) return collections
    return collections.filter((c) => c.name.toLowerCase().includes(q))
  }, [collections, search])

  async function create() {
    if (!newName.trim()) return
    setCreating(true)
    try {
      // durable-aware create: durable:false means the Telegram pin hasn't
      // landed (throttle window / chain race) — the entry would VANISH on
      // the post-create refetch. Retry the idempotent create with escalating
      // waits (throttle-hint-aware — see durableRetryWaitMs) before showing an
      // honest "sync pending" state.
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

  function openCollection(name: string) {
    setCollection(name)
    setView('database')
  }

  return (
    <div>
      <PageHeader
        title="Collections"
        description="Group related keys into namespaces. Like folders for your data."
        actions={
          <Button size="sm" onClick={() => setCreateOpen(true)} className="h-8 bg-emerald-500 text-emerald-950 hover:bg-emerald-400">
            <FolderPlus className="size-3.5" /> New collection
          </Button>
        }
      />

      <div className="panel">
        {/* Toolbar: search + count */}
        <div className="flex items-center gap-2 border-b border-zinc-800 px-3 py-2.5">
          <div className="relative min-w-0 flex-1 sm:max-w-xs">
            <Search className="pointer-events-none absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-zinc-600" />
            <input
              type="text"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Filter collections…"
              className="h-8 w-full rounded-md border border-zinc-800 bg-[#0c0c0f] pl-8 pr-3 font-mono text-[13px] text-zinc-200 placeholder:text-zinc-600 outline-none transition-colors focus:border-emerald-400/40"
            />
          </div>
          <span className="ml-auto shrink-0 rounded border border-zinc-800 bg-zinc-900/60 px-2 py-0.5 font-mono text-[10px] uppercase tracking-wide text-zinc-500">
            {filtered.length} collections
          </span>
        </div>

        {isLoading ? (
          <div className="grid place-items-center py-16">
            <Loader2 className="size-5 animate-spin text-emerald-500" />
          </div>
        ) : filtered.length === 0 ? (
          <EmptyState
            icon={<FolderTree className="size-5" />}
            title={search ? 'No matches' : 'No collections yet'}
            hint={search ? 'Try a different search term.' : 'Create your first collection to namespace your keys.'}
          />
        ) : (
          <div className="max-h-[calc(100vh-19rem)] overflow-auto scroll-slim">
            <table className="w-full border-collapse">
              <thead className="sticky top-0 z-10 bg-[#0c0c0f]">
                <tr className="border-b border-zinc-800">
                  <Th className="w-[40%] min-w-48">Name</Th>
                  <Th className="w-28">Keys</Th>
                  <Th className="w-36 hidden sm:table-cell">Created</Th>
                  <Th className="w-28 text-right" aria-label="Actions" />
                </tr>
              </thead>
              <tbody>
                {filtered.map((c) => (
                  <tr
                    key={c.id}
                    onClick={() => openCollection(c.name)}
                    className="group cursor-pointer border-b border-zinc-800/60 transition-colors hover:bg-zinc-900/50"
                  >
                    <Td className="max-w-0 truncate font-mono text-[13px] font-medium text-zinc-200">
                      <span className="flex items-center gap-2">
                        <FolderTree className="size-3.5 shrink-0 text-zinc-600" />
                        {c.name}
                        {c.name === 'default' && (
                          <span className="shrink-0 rounded border border-zinc-800 px-1.5 py-0.5 font-mono text-[9px] uppercase tracking-wide text-zinc-600">
                            protected
                          </span>
                        )}
                      </span>
                    </Td>
                    <Td className="font-mono tabular text-zinc-400">{c.records}</Td>
                    <Td className="hidden font-mono text-[12px] tabular text-zinc-500 sm:table-cell">
                      {timeAgo(c.createdAt)}
                    </Td>
                    <Td className="text-right">
                      <div className="flex items-center justify-end gap-1">
                        <button
                          onClick={(e) => {
                            e.stopPropagation()
                            openCollection(c.name)
                          }}
                          className="hidden items-center gap-1 rounded-md border border-zinc-800 px-2 py-1 font-mono text-[11px] text-zinc-500 transition-colors hover:border-zinc-700 hover:text-zinc-200 group-hover:flex"
                          title="Open in Data Explorer"
                        >
                          <Table2 className="size-3" /> Open
                        </button>
                        <button
                          onClick={(e) => {
                            e.stopPropagation()
                            setDeleteTarget(c)
                          }}
                          disabled={c.name === 'default'}
                          className={c.name === 'default' ? 'cursor-not-allowed text-zinc-800' : 'text-zinc-600 hover:text-red-400'}
                          title={c.name === 'default' ? 'The default collection is protected' : `Delete "${c.name}"`}
                          aria-label={`Delete collection ${c.name}`}
                        >
                          <Trash2 className="size-3.5" />
                        </button>
                      </div>
                    </Td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>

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
            className="h-9 rounded-md border-zinc-800 bg-[#0c0c0f] font-mono text-[13px] text-zinc-200 placeholder:text-zinc-600"
            onKeyDown={(e) => e.key === 'Enter' && create()}
            autoFocus
          />
          <DialogFooter>
            <Button variant="ghost" onClick={() => setCreateOpen(false)} className="text-zinc-400 hover:bg-zinc-800/40 hover:text-zinc-100">
              Cancel
            </Button>
            <Button onClick={create} disabled={creating || !newName.trim()} className="bg-emerald-500 text-emerald-950 hover:bg-emerald-400">
              {creating ? <Loader2 className="size-4 animate-spin" /> : <Plus className="size-4" />} Create
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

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
    </div>
  )
}
