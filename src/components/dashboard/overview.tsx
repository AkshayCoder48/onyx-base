'use client'

import { useMemo, useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import {
  Plus,
  PenLine,
  Trash2,
  FileUp,
  FileX2,
  FolderTree,
  ArrowDownToLine,
  Activity as ActivityIcon,
  ChevronRight,
  Boxes,
} from 'lucide-react'
import { useApi, type StatsView, type LogView, type AnalyticsView, type CollectionView } from '@/lib/api'
import { useOnyxBase } from '@/lib/store'
import { PageHeader, ViewAllLink } from './shell'
import { StatusDot, PanelHeader, EmptyState, formatBytes, timeAgo, type StatusLevel } from './shared'
import { cn } from '@/lib/utils'

/* ═══════════════════════════════════════════════════════════════════════════
   Overview — a real database dashboard. Information-dense, no marketing
   hero: stat row, subsystem health, live activity feed, top keys, and a
   collections quick list. All numbers come from the real API responses —
   nothing is fabricated.
   ═══════════════════════════════════════════════════════════════════════════ */

interface HealthResponse {
  ok: boolean
  status: 'healthy' | 'degraded' | 'unhealthy'
  components: {
    api: StatusLevel
    database: StatusLevel
    telegram: StatusLevel
    realtime: StatusLevel
  }
  details: {
    api: string
    database: string
    telegram: string
    realtime: string
  }
  timestamp: string
  elapsedMs: number
}

type ActivityFilter = 'all' | 'get' | 'set' | 'create' | 'delete' | 'file'

const FILTERS: { value: ActivityFilter; label: string }[] = [
  { value: 'all', label: 'all' },
  { value: 'get', label: 'get' },
  { value: 'set', label: 'set' },
  { value: 'create', label: 'create' },
  { value: 'delete', label: 'delete' },
  { value: 'file', label: 'file' },
]

/** Action → feed icon (colored by family). */
function actionIcon(action: string): { icon: React.ComponentType<{ className?: string }>; className: string } {
  switch (action) {
    case 'create':
      return { icon: Plus, className: 'text-sky-400' }
    case 'set':
      return { icon: PenLine, className: 'text-emerald-400' }
    case 'delete':
      return { icon: Trash2, className: 'text-red-400' }
    case 'file.upload':
      return { icon: FileUp, className: 'text-violet-400' }
    case 'file.delete':
      return { icon: FileX2, className: 'text-violet-400' }
    case 'collections':
      return { icon: Boxes, className: 'text-amber-400' }
    case 'get':
      return { icon: ArrowDownToLine, className: 'text-zinc-500' }
    default:
      return { icon: ActivityIcon, className: 'text-zinc-500' }
  }
}

export function Overview() {
  const api = useApi()
  const user = useOnyxBase((s) => s.user)
  const setView = useOnyxBase((s) => s.setView)
  const setCollection = useOnyxBase((s) => s.setCollection)

  const { data: stats } = useQuery({
    queryKey: ['stats'],
    queryFn: () => api<StatsView>('/api/dashboard/stats'),
  })
  const { data: logs } = useQuery({
    queryKey: ['logs'],
    queryFn: () => api<{ logs: LogView[] }>('/api/dashboard/logs?limit=200'),
  })
  const { data: analytics } = useQuery({
    queryKey: ['analytics'],
    queryFn: () => api<AnalyticsView>('/api/dashboard/analytics'),
    staleTime: 30_000,
  })
  const { data: collectionsData } = useQuery({
    queryKey: ['collections'],
    queryFn: () => api<{ collections: CollectionView[] }>('/api/dashboard/collections'),
  })
  // Public component health (same cache key as Diagnostics so it's shared).
  const { data: health } = useQuery({
    queryKey: ['health'],
    queryFn: () => api<HealthResponse>('/api/health'),
    refetchInterval: 30_000,
  })

  /* "+N today" delta — from the real activityByDay map, never fabricated. */
  const todayKey = new Date().toISOString().slice(0, 10)
  const todayCount = stats?.activityByDay?.[todayKey] ?? 0

  const cards = [
    { label: 'Keys', value: stats?.records ?? '—', delta: null as string | null },
    { label: 'Collections', value: stats?.collections ?? '—', delta: null as string | null },
    { label: 'Files', value: stats?.files ?? 0, delta: null as string | null },
    { label: 'Storage', value: stats?.fileBytes !== undefined ? formatBytes(stats.fileBytes ?? 0) : '—', delta: null as string | null },
    {
      label: 'API Requests',
      value: stats?.logs ?? '—',
      delta: todayCount > 0 ? `+${todayCount} today` : null,
    },
  ]

  const [filter, setFilter] = useState<ActivityFilter>('all')
  const activity = useMemo(() => {
    const list = logs?.logs ?? []
    if (filter === 'all') return list.slice(0, 8)
    return list
      .filter((l) => (filter === 'file' ? l.action.startsWith('file.') : l.action === filter))
      .slice(0, 8)
  }, [logs, filter])

  const topKeys = (analytics?.topKeys ?? []).slice(0, 8)
  const maxTopKey = Math.max(1, ...topKeys.map((k) => k.count))
  const collections = collectionsData?.collections ?? []

  return (
    <div>
      <PageHeader
        title="Overview"
        description={`${user?.userId ?? '…'} · ${user?.isAdmin ? 'admin · unlimited' : (user?.plan ?? 'unlimited')} · v7 LSM storage engine`}
        actions={
          <button
            onClick={() => setView('database')}
            className="inline-flex h-8 items-center gap-1.5 rounded-md bg-emerald-500 px-3 text-[13px] font-medium text-emerald-950 transition-colors hover:bg-emerald-400"
          >
            <ChevronRight className="size-3.5" /> Open Data Explorer
          </button>
        }
      />

      {/* ── Stat cards row ── */}
      <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 xl:grid-cols-5">
        {cards.map((c) => (
          <div key={c.label} className="panel px-4 py-3">
            <div className="text-xs uppercase tracking-wider text-zinc-500">{c.label}</div>
            <div className="mt-1 font-mono text-2xl leading-none tabular text-zinc-100">{c.value}</div>
            {c.delta && <div className="mt-1.5 font-mono text-[11px] text-emerald-400">{c.delta}</div>}
          </div>
        ))}
      </div>

      <div className="mt-3 grid gap-3 lg:grid-cols-3">
        {/* ── Recent activity feed ── */}
        <div className="panel lg:col-span-2">
          <PanelHeader
            title="Recent activity"
            meta={<span className="font-mono">{logs?.logs?.length ?? 0} events</span>}
            actions={<ViewAllLink onClick={() => setView('logs')} />}
          />
          {/* Client-side filter chips */}
          <div className="flex flex-wrap items-center gap-1.5 border-b border-zinc-800/60 px-4 py-2">
            {FILTERS.map((f) => (
              <button
                key={f.value}
                onClick={() => setFilter(f.value)}
                className={cn(
                  'h-6 rounded-full border px-2.5 font-mono text-[10px] uppercase tracking-wide transition-colors',
                  filter === f.value
                    ? 'border-emerald-400/40 bg-emerald-400/10 text-emerald-400'
                    : 'border-zinc-800 text-zinc-500 hover:border-zinc-700 hover:text-zinc-300',
                )}
              >
                {f.label}
              </button>
            ))}
          </div>
          {activity.length === 0 ? (
            <EmptyState
              icon={<ActivityIcon className="size-5" />}
              title="No activity yet"
              hint="Reads, writes, and auth events will appear here as you use the API."
            />
          ) : (
            <div className="max-h-96 divide-y divide-zinc-800/60 overflow-y-auto scroll-slim">
              {activity.map((l) => {
                const meta = actionIcon(l.action)
                const Icon = meta.icon
                return (
                  <div key={l.id} className="flex items-center gap-2.5 px-4 py-2 hover:bg-zinc-900/40">
                    <Icon className={cn('size-3.5 shrink-0', meta.className)} />
                    <span className="min-w-0 flex-1 truncate font-mono text-[13px] text-zinc-300">
                      {l.key ?? l.action}
                      {l.detail && <span className="ml-2 text-zinc-600">{l.detail}</span>}
                    </span>
                    <span className="hidden shrink-0 font-mono text-[10px] uppercase tracking-wide text-zinc-600 sm:block">
                      {l.source}
                    </span>
                    <span className="shrink-0 font-mono text-[11px] tabular text-zinc-500">{timeAgo(l.createdAt)}</span>
                  </div>
                )
              })}
            </div>
          )}
        </div>

        {/* ── Database health ── */}
        <div className="panel self-start">
          <PanelHeader
            title="Database health"
            meta={
              health ? (
                <span className="flex items-center gap-1.5">
                  <StatusDot status={health.status} />
                  <span className="font-mono text-[11px]">{health.status}</span>
                </span>
              ) : (
                <span className="font-mono text-[11px] text-zinc-600">checking…</span>
              )
            }
          />
          <div className="divide-y divide-zinc-800/60">
            <HealthRow
              label="API"
              status={health?.components.api}
              detail={health?.details.api ?? 'this Next.js process'}
            />
            <HealthRow
              label="Database"
              status={health?.components.database}
              detail={health?.details.database ?? 'local cache'}
            />
            <HealthRow
              label="Telegram"
              status={health?.components.telegram}
              detail={health?.details.telegram ?? 'backup transport'}
            />
            <HealthRow
              label="Realtime"
              status={health?.components.realtime}
              detail={health?.details.realtime ?? 'socket.io service'}
            />
          </div>
        </div>
      </div>

      <div className="mt-3 grid gap-3 lg:grid-cols-3">
        {/* ── Top keys ── */}
        <div className="panel self-start">
          <PanelHeader
            title="Top keys"
            meta={<span className="font-mono">{analytics?.totalEvents ?? 0} events</span>}
          />
          {topKeys.length === 0 ? (
            <EmptyState icon={<ActivityIcon className="size-5" />} title="No key activity yet" />
          ) : (
            <div className="space-y-2.5 px-4 py-3">
              {topKeys.map((k) => (
                <button
                  key={k.key}
                  onClick={() => {
                    setView('database')
                  }}
                  className="block w-full text-left"
                  title={`${k.count} events`}
                >
                  <div className="flex items-baseline justify-between gap-3">
                    <span className="min-w-0 flex-1 truncate font-mono text-[12px] text-zinc-300">{k.key}</span>
                    <span className="shrink-0 font-mono text-[11px] tabular text-zinc-500">{k.count}</span>
                  </div>
                  <div className="mt-1 h-1 overflow-hidden rounded-full bg-zinc-800/70">
                    <div
                      className="h-full rounded-full bg-emerald-500"
                      style={{ width: `${Math.max(4, (k.count / maxTopKey) * 100)}%` }}
                    />
                  </div>
                </button>
              ))}
            </div>
          )}
        </div>

        {/* ── Collections quick list ── */}
        <div className="panel lg:col-span-2 self-start">
          <PanelHeader
            title="Collections"
            meta={<span className="font-mono">{collections.length}</span>}
            actions={<ViewAllLink onClick={() => setView('collections')} />}
          />
          {collections.length === 0 ? (
            <EmptyState
              icon={<FolderTree className="size-5" />}
              title="No collections yet"
              hint="Collections namespace your keys."
            />
          ) : (
            <div className="max-h-72 divide-y divide-zinc-800/60 overflow-y-auto scroll-slim">
              {collections.map((c) => (
                <button
                  key={c.id}
                  onClick={() => {
                    setCollection(c.name)
                    setView('database')
                  }}
                  className="flex w-full items-center gap-2.5 px-4 py-2 text-left transition-colors hover:bg-zinc-900/40"
                >
                  <FolderTree className="size-3.5 shrink-0 text-zinc-600" />
                  <span className="min-w-0 flex-1 truncate font-mono text-[13px] text-zinc-300">{c.name}</span>
                  <span className="shrink-0 font-mono text-[11px] tabular text-zinc-500">
                    {c.records} keys
                  </span>
                  <ChevronRight className="size-3.5 shrink-0 text-zinc-600" />
                </button>
              ))}
            </div>
          )}
        </div>
      </div>
    </div>
  )
}

/* ── Health row — status dot + label + honest detail ── */
function HealthRow({ label, status, detail }: { label: string; status?: StatusLevel; detail?: string }) {
  const level: StatusLevel = status ?? 'offline'
  return (
    <div className="flex items-center gap-2.5 px-4 py-2.5">
      <StatusDot status={level} className={level === 'healthy' ? 'pulse-dot' : undefined} />
      <span className="w-20 shrink-0 text-[13px] text-zinc-200">{label}</span>
      <span
        className={cn(
          'w-16 shrink-0 font-mono text-[11px] uppercase tracking-wide',
          level === 'healthy' && 'text-emerald-400',
          level === 'degraded' && 'text-amber-400',
          level === 'unhealthy' && 'text-red-400',
          level === 'offline' && 'text-zinc-500',
        )}
      >
        {level}
      </span>
      <span className="min-w-0 flex-1 truncate font-mono text-[11px] text-zinc-500" title={detail}>
        {detail}
      </span>
    </div>
  )
}
