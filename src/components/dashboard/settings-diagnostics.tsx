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


export function DiagnosticsTab() {
  const api = useApi()
  const qc = useQueryClient()
  const [runningFull, setRunningFull] = useState(false)

  const { data: health, refetch: refetchHealth, isFetching: healthFetching } = useQuery({
    queryKey: ['health'],
    queryFn: () => api<HealthResponse>('/api/health'),
    refetchInterval: 30000,
  })


  async function runFullDiagnostic() {
    setRunningFull(true)
    try {
      await refetchHealth()
      // Hit the Telegram probe endpoint directly.
      await api('/api/dashboard/status?forceProbe=1', { method: 'GET' })
      qc.invalidateQueries({ queryKey: ['health'] })
      qc.invalidateQueries({ queryKey: ['telegram-status'] })
      toast.success('Full diagnostic completed')
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Diagnostic failed')
    } finally {
      setRunningFull(false)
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

