'use client'

import { useMemo } from 'react'
import { useQuery } from '@tanstack/react-query'
import { Activity, FolderTree, Loader2, TrendingUp, Type } from 'lucide-react'
import { useApi, type AnalyticsView, type StatsView } from '@/lib/api'
import { PageHeader } from './shell'
import { PanelHeader, Td } from './shared'
import {
  Area,
  AreaChart,
  Bar,
  BarChart,
  CartesianGrid,
  Cell,
  Legend,
  Pie,
  PieChart,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from 'recharts'

/* ═══════════════════════════════════════════════════════════════════════════
   OPERATIONS (analytics) — real data only, from two cached queries:
     ['analytics'] → byCollection, byType, series, topKeys, totalEvents
     ['stats']     → activityByDay, activityByAction
   Dark recharts: zinc-800 grid, zinc-500 axes, emerald series, dark tooltips.
   ═══════════════════════════════════════════════════════════════════════════ */

const EMERALD = '#10b981'
const SKY = '#38bdf8'
const AMBER = '#f59e0b'
const FUCHSIA = '#d946ef'
const VIOLET = '#8b5cf6'

const PIE_COLORS = [EMERALD, SKY, AMBER, FUCHSIA, VIOLET]

const AXIS_TICK = { fontSize: 10, fill: '#8e8e96' }

const TOOLTIP_STYLE = {
  background: '#101013',
  border: '1px solid #27272a',
  borderRadius: 6,
  fontSize: 12,
  color: '#d4d4d8',
  padding: '6px 10px',
}
const TOOLTIP_LABEL = { color: '#8e8e96', fontSize: 11, fontFamily: 'var(--font-jetbrains-mono), monospace' }
const TOOLTIP_CURSOR = { fill: 'rgba(16, 185, 129, 0.06)' }

export function AnalyticsView() {
  const api = useApi()
  const { data, isLoading } = useQuery({
    queryKey: ['analytics'],
    queryFn: () => api<AnalyticsView>('/api/dashboard/analytics'),
  })
  const { data: stats } = useQuery({
    queryKey: ['stats'],
    queryFn: () => api<StatsView>('/api/dashboard/stats'),
  })

  /* Activity by action — from the stats rollup, top 8 by count. */
  const byAction = useMemo(() => {
    const entries = Object.entries(stats?.activityByAction ?? {})
    return entries
      .map(([action, count]) => ({ action, count }))
      .sort((a, b) => b.count - a.count)
      .slice(0, 8)
  }, [stats])

  if (isLoading) {
    return (
      <div>
        <PageHeader title="Operations" description="Usage insights across your data and API traffic." />
        <div className="grid place-items-center py-16">
          <Loader2 className="size-5 animate-spin text-zinc-500" />
        </div>
      </div>
    )
  }

  const d = data ?? { byCollection: [], byType: [], series: [], topKeys: [], totalEvents: 0 }
  const totalRecords = d.byCollection.reduce((s, c) => s + c.records, 0)
  const hasSeries = d.series.length > 0
  const hasTypes = d.byType.length > 0

  return (
    <div>
      <PageHeader title="Operations" description="Usage insights across your data and API traffic — derived from the same logs the Logs tab shows, rolled up." />

      {/* ── KPI row ── */}
      <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
        <Kpi icon={Activity} label="Events (14d)" value={d.totalEvents} />
        <Kpi icon={FolderTree} label="Collections" value={d.byCollection.length} />
        <Kpi icon={TrendingUp} label="Records" value={totalRecords} />
        <Kpi icon={Type} label="Value types" value={d.byType.length} />
      </div>

      <div className="mt-3 grid gap-3 lg:grid-cols-2">
        {/* ── Operations over time (area) ── */}
        <div className="panel">
          <PanelHeader title="Operations over time" meta={<span className="font-mono">events / day · 14d</span>} />
          <div className="h-60 px-2 py-3">
            {hasSeries ? (
              <ResponsiveContainer width="100%" height="100%">
                <AreaChart data={d.series} margin={{ top: 4, right: 8, bottom: 0, left: -16 }}>
                  <defs>
                    <linearGradient id="opsFill" x1="0" y1="0" x2="0" y2="1">
                      <stop offset="0%" stopColor={EMERALD} stopOpacity={0.28} />
                      <stop offset="100%" stopColor={EMERALD} stopOpacity={0.02} />
                    </linearGradient>
                  </defs>
                  <CartesianGrid strokeDasharray="3 3" stroke="#27272a" vertical={false} />
                  <XAxis dataKey="day" tick={AXIS_TICK} tickLine={false} axisLine={{ stroke: '#27272a' }} tickFormatter={(v: string) => v.slice(5)} />
                  <YAxis tick={AXIS_TICK} tickLine={false} axisLine={false} allowDecimals={false} />
                  <Tooltip contentStyle={TOOLTIP_STYLE} labelStyle={TOOLTIP_LABEL} cursor={TOOLTIP_CURSOR} />
                  <Area type="monotone" dataKey="count" stroke={EMERALD} strokeWidth={1.5} fill="url(#opsFill)" />
                </AreaChart>
              </ResponsiveContainer>
            ) : (
              <Empty />
            )}
          </div>
        </div>

        {/* ── Activity by action (bar, from stats) ── */}
        <div className="panel">
          <PanelHeader title="Activity by action" meta={<span className="font-mono">all time · top {byAction.length}</span>} />
          <div className="h-60 px-2 py-3">
            {byAction.length > 0 ? (
              <ResponsiveContainer width="100%" height="100%">
                <BarChart data={byAction} margin={{ top: 4, right: 8, bottom: 0, left: -16 }}>
                  <CartesianGrid strokeDasharray="3 3" stroke="#27272a" vertical={false} />
                  <XAxis dataKey="action" tick={AXIS_TICK} tickLine={false} axisLine={{ stroke: '#27272a' }} interval={0} tickFormatter={(v: string) => (v.length > 8 ? v.slice(0, 7) + '…' : v)} />
                  <YAxis tick={AXIS_TICK} tickLine={false} axisLine={false} allowDecimals={false} />
                  <Tooltip contentStyle={TOOLTIP_STYLE} labelStyle={TOOLTIP_LABEL} cursor={TOOLTIP_CURSOR} />
                  <Bar dataKey="count" fill={EMERALD} radius={[2, 2, 0, 0]} maxBarSize={28} />
                </BarChart>
              </ResponsiveContainer>
            ) : (
              <Empty />
            )}
          </div>
        </div>
      </div>

      <div className="mt-3 grid gap-3 lg:grid-cols-2">
        {/* ── Records by collection (bar) ── */}
        <div className="panel">
          <PanelHeader title="Records by collection" meta={<span className="font-mono">{totalRecords} records</span>} />
          <div className="h-64 px-2 py-3">
            {d.byCollection.length > 0 ? (
              <ResponsiveContainer width="100%" height="100%">
                <BarChart data={d.byCollection} margin={{ top: 4, right: 8, bottom: 0, left: -16 }}>
                  <CartesianGrid strokeDasharray="3 3" stroke="#27272a" vertical={false} />
                  <XAxis dataKey="name" tick={{ ...AXIS_TICK, fontFamily: 'var(--font-jetbrains-mono), monospace' }} tickLine={false} axisLine={{ stroke: '#27272a' }} interval={0} tickFormatter={(v: string) => (v.length > 10 ? v.slice(0, 9) + '…' : v)} />
                  <YAxis tick={AXIS_TICK} tickLine={false} axisLine={false} allowDecimals={false} />
                  <Tooltip contentStyle={TOOLTIP_STYLE} labelStyle={TOOLTIP_LABEL} cursor={TOOLTIP_CURSOR} />
                  <Bar dataKey="records" fill={SKY} radius={[2, 2, 0, 0]} maxBarSize={28} />
                </BarChart>
              </ResponsiveContainer>
            ) : (
              <Empty />
            )}
          </div>
        </div>

        {/* ── Value types (donut) ── */}
        <div className="panel">
          <PanelHeader title="Value types" meta={<span className="font-mono">distribution across records</span>} />
          <div className="h-64 px-2 py-3">
            {hasTypes ? (
              <ResponsiveContainer width="100%" height="100%">
                <PieChart>
                  <Pie data={d.byType} dataKey="count" nameKey="type" cx="50%" cy="50%" innerRadius={48} outerRadius={78} paddingAngle={2} stroke="#09090b" strokeWidth={1}>
                    {d.byType.map((_, i) => (
                      <Cell key={i} fill={PIE_COLORS[i % PIE_COLORS.length]} />
                    ))}
                  </Pie>
                  <Legend iconType="circle" iconSize={7} wrapperStyle={{ fontSize: 11, color: '#8e8e96', fontFamily: 'var(--font-jetbrains-mono), monospace' }} />
                  <Tooltip contentStyle={TOOLTIP_STYLE} />
                </PieChart>
              </ResponsiveContainer>
            ) : (
              <Empty />
            )}
          </div>
        </div>
      </div>

      {/* ── Top keys table ── */}
      <div className="panel mt-3">
        <PanelHeader title="Top keys" meta={<span className="font-mono">{d.totalEvents} events · 14d</span>} />
        {d.topKeys.length === 0 ? (
          <Empty />
        ) : (
          <div className="max-h-96 overflow-y-auto scroll-slim">
            <table className="w-full border-collapse">
              <thead className="sticky top-0 bg-[#0c0c0f]">
                <tr className="border-b border-zinc-800">
                  <th className="h-8 w-8 px-3 text-left align-middle text-[10px] font-medium uppercase tracking-wider text-zinc-500">#</th>
                  <th className="h-8 px-3 text-left align-middle text-[10px] font-medium uppercase tracking-wider text-zinc-500">Key</th>
                  <th className="h-8 w-40 px-3 text-left align-middle text-[10px] font-medium uppercase tracking-wider text-zinc-500">Events</th>
                  <th className="h-8 w-24 px-3 text-right align-middle text-[10px] font-medium uppercase tracking-wider text-zinc-500">Count</th>
                </tr>
              </thead>
              <tbody>
                {d.topKeys.map((k, i) => (
                  <tr key={k.key} className="border-b border-zinc-800/60">
                    <Td className="font-mono text-[11px] tabular text-zinc-600">{i + 1}</Td>
                    <Td className="max-w-0 truncate font-mono text-[12px] text-zinc-300">{k.key}</Td>
                    <Td>
                      <div className="h-1.5 overflow-hidden rounded-full bg-zinc-800/70">
                        <div
                          className="h-full rounded-full bg-emerald-500"
                          style={{ width: `${Math.max(4, (k.count / Math.max(...d.topKeys.map((t) => t.count))) * 100)}%` }}
                        />
                      </div>
                    </Td>
                    <Td className="text-right font-mono text-[12px] tabular text-zinc-400">{k.count}</Td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </div>
  )
}

function Kpi({ icon: Icon, label, value }: { icon: React.ComponentType<{ className?: string }>; label: string; value: number }) {
  return (
    <div className="panel px-4 py-3">
      <div className="flex items-center justify-between">
        <span className="text-xs uppercase tracking-wider text-zinc-500">{label}</span>
        <Icon className="size-3.5 text-zinc-600" />
      </div>
      <div className="mt-1 font-mono text-2xl leading-none tabular text-zinc-100">{value}</div>
    </div>
  )
}

function Empty() {
  return <div className="grid h-full place-items-center font-mono text-[11px] text-zinc-600">no data yet</div>
}
