'use client'

import { useMemo, useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { ChevronLeft, ChevronRight, Loader2, RefreshCw, ScrollText, Search } from 'lucide-react'
import { useApi, type LogView } from '@/lib/api'
import { Button } from '@/components/ui/button'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select'
import { PageHeader } from './shell'
import { EmptyState, PanelHeader, Td, timeAgo } from './shared'
import { toast } from 'sonner'
import { cn } from '@/lib/utils'

/* ═══════════════════════════════════════════════════════════════════════════
   LOGS — dense mono audit table. Query key stays EXACTLY ['logs'] (the v7
   boot cache seeds it); the limit selector only changes the queryFn payload
   + triggers an explicit refetch. 8s auto-refresh preserved.
   ═══════════════════════════════════════════════════════════════════════════ */

/** Action → chip color family (TypeBadge-style: 10% bg + 400 text). */
const ACTION_COLORS: Record<string, string> = {
  set: 'border-emerald-400/25 bg-emerald-400/10 text-emerald-400',
  get: 'border-sky-400/25 bg-sky-400/10 text-sky-400',
  delete: 'border-red-400/25 bg-red-400/10 text-red-400',
  create: 'border-sky-400/25 bg-sky-400/10 text-sky-400',
  login: 'border-amber-400/25 bg-amber-400/10 text-amber-400',
  export: 'border-amber-400/25 bg-amber-400/10 text-amber-400',
  collections: 'border-amber-400/25 bg-amber-400/10 text-amber-400',
  share: 'border-fuchsia-400/25 bg-fuchsia-400/10 text-fuchsia-400',
  'api-key': 'border-emerald-400/25 bg-emerald-400/10 text-emerald-400',
  apikey: 'border-emerald-400/25 bg-emerald-400/10 text-emerald-400',
}

/** Broad action family for the filter chips. */
function actionFamily(action: string): string {
  if (action.startsWith('file.')) return 'file'
  if (action.startsWith('apikey') || action.startsWith('api-key')) return 'api-key'
  if (action.startsWith('share')) return 'share'
  if (action.startsWith('collection')) return 'collections'
  if (action === 'login' || action === 'auth' || action === 'register') return 'auth'
  if (['set', 'get', 'delete', 'create', 'incr', 'append'].includes(action)) return 'kv'
  if (action === 'export') return 'export'
  return 'other'
}

const FAMILY_FILTERS = ['all', 'kv', 'file', 'collections', 'api-key', 'share', 'auth', 'export'] as const
type FamilyFilter = (typeof FAMILY_FILTERS)[number]

const LIMITS = [50, 100, 200, 500] as const

const SOURCE_CHIP: Record<string, string> = {
  cli: 'border-emerald-400/25 bg-emerald-400/10 text-emerald-400',
  api: 'border-sky-400/25 bg-sky-400/10 text-sky-400',
  dashboard: 'border-amber-400/25 bg-amber-400/10 text-amber-400',
  system: 'border-zinc-700 bg-zinc-800/40 text-zinc-400',
}

export function LogsView() {
  const api = useApi()
  const [limit, setLimit] = useState<number>(200)
  const [family, setFamily] = useState<FamilyFilter>('all')
  const [search, setSearch] = useState('')
  const [page, setPage] = useState(1)

  const { data, isLoading, refetch, isFetching } = useQuery({
    queryKey: ['logs'],
    queryFn: () => api<{ logs: LogView[] }>(`/api/dashboard/logs?limit=${limit}`),
    refetchInterval: 8000,
  })

  /* Client-side family filter + search (instant, zero network). */
  const filtered = useMemo(() => {
    let list = data?.logs ?? []
    if (family !== 'all') list = list.filter((l) => actionFamily(l.action) === family)
    const q = search.trim().toLowerCase()
    if (q) {
      list = list.filter(
        (l) =>
          (l.key ?? '').toLowerCase().includes(q) ||
          (l.detail ?? '').toLowerCase().includes(q) ||
          l.action.toLowerCase().includes(q) ||
          (l.ip ?? '').toLowerCase().includes(q) ||
          l.source.toLowerCase().includes(q),
      )
    }
    return list
  }, [data, family, search])

  /* 50/page pagination — reset whenever the filter identity changes. */
  const perPage = 50
  const pageCount = Math.max(1, Math.ceil(filtered.length / perPage))
  const rowKey = `${family}|${search}`
  const [lastRowKey, setLastRowKey] = useState(rowKey)
  if (rowKey !== lastRowKey) {
    setLastRowKey(rowKey)
    if (page !== 1) setPage(1)
  }
  const safePage = Math.min(page, pageCount)
  const rows = filtered.slice((safePage - 1) * perPage, safePage * perPage)

  function changeLimit(v: string) {
    const n = Number(v)
    setLimit(n)
    // The query key is fixed (['logs']) so the new limit is picked up by an
    // explicit refetch of the (already mounted) observer.
    void refetch()
    toast.info(`Fetching ${n} log entries`)
  }

  return (
    <div>
      <PageHeader
        title="Logs"
        description="Every read, write, and auth event on your account — auto-refreshing every 8 seconds."
        actions={
          <div className="flex items-center gap-2">
            <Select value={String(limit)} onValueChange={changeLimit}>
              <SelectTrigger className="h-8 w-24 border-zinc-800 bg-[#0c0c0f] font-mono text-[12px] text-zinc-300">
                <SelectValue />
              </SelectTrigger>
              <SelectContent className="border-zinc-800 bg-[#101013]">
                {LIMITS.map((l) => (
                  <SelectItem key={l} value={String(l)} className="font-mono text-[12px] text-zinc-300 focus:bg-zinc-800/60">
                    {l} entries
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            <Button
              variant="outline"
              size="sm"
              onClick={() => void refetch()}
              className="h-8 border-zinc-800 bg-transparent text-zinc-300 hover:bg-zinc-800/40"
            >
              <RefreshCw className={cn('size-3.5', isFetching && 'animate-spin')} /> Refresh
            </Button>
          </div>
        }
      />

      <div className="panel">
        <PanelHeader
          title="Audit trail"
          meta={
            <span className="font-mono">
              {filtered.length} of {data?.logs?.length ?? 0} entries
            </span>
          }
          actions={
            <div className="relative">
              <Search className="pointer-events-none absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-zinc-600" />
              <input
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder="Filter by key, detail, ip…"
                className="h-7 w-48 rounded-md border border-zinc-800 bg-[#0c0c0f] pl-8 pr-2 font-mono text-[12px] text-zinc-200 placeholder:text-zinc-600 focus:border-emerald-400/40 focus:outline-none"
              />
            </div>
          }
        />

        {/* Action-family filter chips */}
        <div className="flex flex-wrap items-center gap-1.5 border-b border-zinc-800/60 px-4 py-2">
          {FAMILY_FILTERS.map((f) => (
            <button
              key={f}
              onClick={() => setFamily(f)}
              className={cn(
                'h-6 rounded-full border px-2.5 font-mono text-[10px] uppercase tracking-wide transition-colors',
                family === f
                  ? 'border-emerald-400/40 bg-emerald-400/10 text-emerald-400'
                  : 'border-zinc-800 text-zinc-500 hover:border-zinc-700 hover:text-zinc-300',
              )}
              aria-pressed={family === f}
            >
              {f}
            </button>
          ))}
        </div>

        {isLoading ? (
          <div className="grid place-items-center py-16">
            <Loader2 className="size-5 animate-spin text-zinc-500" />
          </div>
        ) : rows.length === 0 ? (
          <EmptyState
            icon={<ScrollText className="size-5" />}
            title={search || family !== 'all' ? 'No matching entries' : 'No log entries yet'}
            hint={
              search || family !== 'all'
                ? 'Try a different filter or search term.'
                : 'Reads, writes, and auth events will appear here as you use the API.'
            }
          />
        ) : (
          <>
            {/* Dense mono table — Time | Action | Key | Detail | Source | IP */}
            <div className="max-h-[calc(100vh-24rem)] overflow-auto scroll-slim overscroll-contain">
              <table className="w-full border-collapse">
                <thead className="sticky top-0 z-10 bg-[#0c0c0f]">
                  <tr className="border-b border-zinc-800">
                    <th className="h-8 whitespace-nowrap px-3 text-left align-middle text-[10px] font-medium uppercase tracking-wider text-zinc-500">
                      Time
                    </th>
                    <th className="h-8 px-3 text-left align-middle text-[10px] font-medium uppercase tracking-wider text-zinc-500">Action</th>
                    <th className="h-8 px-3 text-left align-middle text-[10px] font-medium uppercase tracking-wider text-zinc-500">Key</th>
                    <th className="h-8 px-3 text-left align-middle text-[10px] font-medium uppercase tracking-wider text-zinc-500">Detail</th>
                    <th className="h-8 hidden px-3 text-left align-middle text-[10px] font-medium uppercase tracking-wider text-zinc-500 sm:table-cell">Source</th>
                    <th className="h-8 hidden px-3 text-left align-middle text-[10px] font-medium uppercase tracking-wider text-zinc-500 lg:table-cell">IP</th>
                  </tr>
                </thead>
                <tbody>
                  {rows.map((l) => (
                    <tr key={l.id} className="border-b border-zinc-800/50 transition-colors hover:bg-zinc-900/50">
                      <Td className="whitespace-nowrap">
                        <span className="font-mono text-[12px] tabular text-zinc-300">
                          {new Date(l.createdAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' })}
                        </span>
                        <span className="ml-2 hidden font-mono text-[10px] text-zinc-600 md:inline">{timeAgo(l.createdAt)}</span>
                      </Td>
                      <Td>
                        <span
                          className={cn(
                            'inline-flex items-center rounded border px-1.5 py-0.5 font-mono text-[10px] uppercase tracking-wide',
                            ACTION_COLORS[l.action] ?? 'border-zinc-700 bg-zinc-800/40 text-zinc-400',
                          )}
                          title={l.action}
                        >
                          {l.action}
                        </span>
                      </Td>
                      <Td className="max-w-48">
                        <span className="block truncate font-mono text-[12px] text-zinc-300">{l.key ?? '—'}</span>
                      </Td>
                      <Td className="max-w-64">
                        <span className="block truncate font-mono text-[11px] text-zinc-600" title={l.detail ?? undefined}>
                          {l.detail ?? ''}
                        </span>
                      </Td>
                      <Td className="hidden sm:table-cell">
                        <span
                          className={cn(
                            'inline-flex items-center rounded border px-1.5 py-px font-mono text-[9px] uppercase tracking-wide',
                            SOURCE_CHIP[l.source] ?? 'border-zinc-700 bg-zinc-800/40 text-zinc-400',
                          )}
                        >
                          {l.source}
                        </span>
                      </Td>
                      <Td className="hidden font-mono text-[11px] tabular text-zinc-600 lg:table-cell">{l.ip ?? '—'}</Td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>

            {/* Compact pager footer */}
            <div className="flex items-center justify-between gap-3 border-t border-zinc-800 px-4 py-2">
              <span className="font-mono text-[11px] tabular text-zinc-500">
                rows {filtered.length === 0 ? 0 : (safePage - 1) * perPage + 1}–{Math.min(safePage * perPage, filtered.length)} of {filtered.length}
              </span>
              <div className="flex items-center gap-1">
                <Button
                  variant="outline"
                  size="icon"
                  className="size-7 border-zinc-800 bg-transparent"
                  disabled={safePage <= 1}
                  onClick={() => setPage(safePage - 1)}
                  aria-label="Previous page"
                >
                  <ChevronLeft className="size-3.5" />
                </Button>
                <span className="px-1 font-mono text-[11px] tabular text-zinc-500">
                  {safePage}/{Math.max(pageCount, 1)}
                </span>
                <Button
                  variant="outline"
                  size="icon"
                  className="size-7 border-zinc-800 bg-transparent"
                  disabled={safePage >= pageCount}
                  onClick={() => setPage(safePage + 1)}
                  aria-label="Next page"
                >
                  <ChevronRight className="size-3.5" />
                </Button>
              </div>
            </div>
          </>
        )}
      </div>
    </div>
  )
}
