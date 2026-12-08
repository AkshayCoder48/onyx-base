'use client'

import { useState } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import {
  AlertTriangle,
  CheckCircle2,
  Clock,
  Database,
  Heart,
  Loader2,
  RefreshCw,
  RotateCcw,
  Send,
  Server,
  Wifi,
  XCircle,
} from 'lucide-react'
import { useApi } from '@/lib/api'
import { Button } from '@/components/ui/button'
import { PanelHeader } from './shared'
import { StatusDot, type StatusLevel } from './shared'
import { toast } from 'sonner'
import { cn } from '@/lib/utils'

/* ═══════════════════════════════════════════════════════════════════════════
   SETTINGS · DIAGNOSTICS — the old system panel, folded in 1:1:
   /api/health panel (['health'], 30s), the durable-write queue
   (['storage-queue'], 15s), the full-diagnostic force probe
   (/api/dashboard/status?forceProbe=1) and the retry-all-failed action.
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
  requestId?: string
}

interface QueueSnapshot {
  total: number
  pending: number
  inFlight: number
  durable: number
  retrying: number
  failed: number
  reconciled: number
  operations: Array<{
    id: string
    operation: string
    collection: string
    key: string
    status: string
    attempts: number
    maxAttempts: number
    lastError?: string
    lastErrorCategory?: string
    createdAt: number
    updatedAt: number
    nextAttemptAt: number
  }>
}

export function DiagnosticsTab() {
  const api = useApi()
  const qc = useQueryClient()
  const [runningFull, setRunningFull] = useState(false)
  const [retrying, setRetrying] = useState(false)

  const { data: health, refetch: refetchHealth, isFetching: healthFetching } = useQuery({
    queryKey: ['health'],
    queryFn: () => api<HealthResponse>('/api/health'),
    refetchInterval: 30000,
  })

  const { data: queue, refetch: refetchQueue } = useQuery({
    queryKey: ['storage-queue'],
    queryFn: () => api<QueueSnapshot>('/api/dashboard/diagnostics/queue'),
    refetchInterval: 15000,
  })

  async function runFullDiagnostic() {
    setRunningFull(true)
    try {
      // Force fresh fetches of health + queue.
      await Promise.all([refetchHealth(), refetchQueue()])
      // Hit the Telegram probe endpoint directly.
      await api('/api/dashboard/status?forceProbe=1', { method: 'GET' })
      qc.invalidateQueries({ queryKey: ['health'] })
      qc.invalidateQueries({ queryKey: ['storage-queue'] })
      qc.invalidateQueries({ queryKey: ['telegram-status'] })
      toast.success('Full diagnostic completed')
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Diagnostic failed')
    } finally {
      setRunningFull(false)
    }
  }

  async function retryAllFailed() {
    setRetrying(true)
    try {
      const res = await api<{ retried: number }>('/api/dashboard/diagnostics/queue/retry', { method: 'POST' })
      toast.success(`Re-queued ${res.retried} failed operation${res.retried === 1 ? '' : 's'}`)
      refetchQueue()
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Retry failed')
    } finally {
      setRetrying(false)
    }
  }

  const components = health?.components
  const overall: StatusLevel = health?.status ?? 'offline'

  return (
    <div className="max-w-4xl space-y-3">
      {/* ── System status ── */}
      <div className="panel">
        <PanelHeader
          title="System status"
          meta={
            health ? (
              <span className="flex items-center gap-1.5">
                <StatusDot status={overall} />
                <span className="font-mono text-[11px]">{overall}</span>
              </span>
            ) : (
              <span className="font-mono text-[11px] text-zinc-600">checking…</span>
            )
          }
          actions={
            <>
              <Button size="sm" variant="outline" onClick={() => void refetchHealth()} disabled={healthFetching} className="h-7 border-zinc-800 bg-transparent text-[12px] text-zinc-300 hover:bg-zinc-800/40">
                {healthFetching ? <Loader2 className="size-3.5 animate-spin" /> : <RefreshCw className="size-3.5" />}
                Refresh
              </Button>
              <Button size="sm" onClick={() => void runFullDiagnostic()} disabled={runningFull} className="h-7 bg-emerald-500 text-[12px] text-emerald-950 hover:bg-emerald-400">
                {runningFull ? <Loader2 className="size-3.5 animate-spin" /> : <Heart className="size-3.5" />}
                Full diagnostic
              </Button>
            </>
          }
        />
        <div className="grid gap-2 px-4 py-3 sm:grid-cols-2 lg:grid-cols-4">
          <ComponentTile label="API" status={components?.api ?? 'offline'} detail={health?.details.api} icon={Server} />
          <ComponentTile label="Database" status={components?.database ?? 'offline'} detail={health?.details.database} icon={Database} />
          <ComponentTile label="Telegram" status={components?.telegram ?? 'offline'} detail={health?.details.telegram} icon={Send} />
          <ComponentTile label="Realtime" status={components?.realtime ?? 'offline'} detail={health?.details.realtime} icon={Wifi} />
        </div>
        {(health?.requestId || health?.timestamp) && (
          <div className="flex flex-wrap items-center gap-3 border-t border-zinc-800/60 px-4 py-2 font-mono text-[10px] text-zinc-600">
            {health?.requestId && <span>last check req: {health.requestId}</span>}
            {health?.timestamp && (
              <span className="ml-auto">
                Last health check: {new Date(health.timestamp).toLocaleString()} ({health.elapsedMs}ms)
              </span>
            )}
          </div>
        )}
      </div>

      {/* ── Durable write queue ── */}
      <div className="panel">
        <PanelHeader
          title="Durable write queue"
          meta={
            queue ? (
              <span className="font-mono">
                {queue.pending} pending · {queue.inFlight} in flight · {queue.failed} failed
              </span>
            ) : undefined
          }
          actions={
            <>
              {queue && queue.failed > 0 && (
                <Button size="sm" variant="outline" onClick={() => void retryAllFailed()} disabled={retrying} className="h-7 border-zinc-800 bg-transparent text-[12px] text-zinc-300 hover:bg-zinc-800/40">
                  {retrying ? <Loader2 className="size-3.5 animate-spin" /> : <RotateCcw className="size-3.5" />}
                  Retry all failed ({queue.failed})
                </Button>
              )}
              <Button size="sm" variant="outline" onClick={() => void refetchQueue()} className="h-7 border-zinc-800 bg-transparent text-zinc-300 hover:bg-zinc-800/40" aria-label="Refresh queue">
                <RefreshCw className="size-3.5" />
              </Button>
            </>
          }
        />
        {!queue ? (
          <div className="grid place-items-center py-10">
            <Loader2 className="size-5 animate-spin text-zinc-500" />
          </div>
        ) : (
          <>
            <div className="grid grid-cols-2 gap-2 px-4 py-3 sm:grid-cols-4">
              <QueueStat label="Pending" value={queue.pending} color="text-amber-400" />
              <QueueStat label="In flight" value={queue.inFlight} color="text-sky-400" />
              <QueueStat label="Durable" value={queue.durable} color="text-emerald-400" />
              <QueueStat label="Failed" value={queue.failed} color="text-red-400" />
            </div>

            {queue.operations.length === 0 ? (
              <div className="border-t border-zinc-800/60 px-4 py-3 text-center font-mono text-[11px] text-zinc-600">
                No operations in the queue. Every write is durably mirrored.
              </div>
            ) : (
              <div className="max-h-96 divide-y divide-zinc-800/60 overflow-y-auto scroll-slim border-t border-zinc-800/60">
                {queue.operations
                  .filter((op) => op.status !== 'durable')
                  .slice(0, 50)
                  .map((op) => (
                    <div key={op.id} className="flex items-start gap-3 p-3 font-mono text-[11px]">
                      <div className="mt-0.5 w-16 shrink-0 text-[10px] text-zinc-600">{op.operation}</div>
                      <div className="min-w-0 flex-1">
                        <div className="mb-0.5 flex items-center gap-2">
                          <code className="truncate text-zinc-300">{op.collection}/{op.key || '—'}</code>
                          <span
                            className={cn(
                              'rounded border px-1.5 py-px text-[9px] uppercase',
                              op.status === 'failed'
                                ? 'border-red-400/25 bg-red-400/10 text-red-400'
                                : op.status === 'retrying'
                                  ? 'border-amber-400/25 bg-amber-400/10 text-amber-400'
                                  : op.status === 'pending'
                                    ? 'border-sky-400/25 bg-sky-400/10 text-sky-400'
                                    : 'border-zinc-700 bg-zinc-800/40 text-zinc-400',
                            )}
                          >
                            {op.status}
                          </span>
                          <span className="ml-auto shrink-0 text-[10px] text-zinc-600">
                            attempt {op.attempts}/{op.maxAttempts}
                          </span>
                        </div>
                        {op.lastError && (
                          <p className="break-all font-mono text-[10px] text-red-400/80">{op.lastError}</p>
                        )}
                        {op.status === 'retrying' && op.nextAttemptAt && (
                          <p className="text-[10px] text-zinc-500">
                            next retry in {Math.max(0, Math.ceil((op.nextAttemptAt - Date.now()) / 1000))}s
                          </p>
                        )}
                      </div>
                    </div>
                  ))}
              </div>
            )}
          </>
        )}
      </div>
    </div>
  )
}

const STATUS_ICON: Record<string, typeof CheckCircle2> = {
  healthy: CheckCircle2,
  degraded: AlertTriangle,
  unhealthy: XCircle,
  offline: Clock,
}

function ComponentTile({
  label,
  status,
  detail,
  icon: Icon,
}: {
  label: string
  status: StatusLevel
  detail?: string
  icon: typeof Server
}) {
  const StatusIcon = STATUS_ICON[status] ?? Clock
  return (
    <div className="panel-sub p-3">
      <div className="mb-2 flex items-center gap-2">
        <Icon className="size-3.5 text-zinc-600" />
        <span className="text-[10px] uppercase tracking-wider text-zinc-500">{label}</span>
        <StatusIcon
          className={cn(
            'ml-auto size-3.5',
            status === 'healthy' && 'text-emerald-400',
            status === 'degraded' && 'text-amber-400',
            status === 'unhealthy' && 'text-red-400',
            status === 'offline' && 'text-zinc-600',
          )}
        />
      </div>
      <div
        className={cn(
          'text-[12px] font-medium',
          status === 'healthy' && 'text-emerald-400',
          status === 'degraded' && 'text-amber-400',
          status === 'unhealthy' && 'text-red-400',
          status === 'offline' && 'text-zinc-500',
        )}
      >
        {status}
      </div>
      {detail && <p className="mt-1 truncate font-mono text-[10px] text-zinc-600" title={detail}>{detail}</p>}
    </div>
  )
}

function QueueStat({ label, value, color }: { label: string; value: number; color: string }) {
  return (
    <div className="panel-sub p-3">
      <div className="mb-1 flex items-center gap-2">
        <Clock className={cn('size-3.5', color)} />
        <span className="text-[10px] uppercase tracking-wider text-zinc-500">{label}</span>
      </div>
      <div className={cn('font-mono text-xl font-medium tabular', color)}>{value}</div>
    </div>
  )
}
