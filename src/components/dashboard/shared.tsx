'use client'

import type { ReactNode } from 'react'
import { cn } from '@/lib/utils'

/* ═══════════════════════════════════════════════════════════════════════════
   ONYXBASE shared primitives — dark database platform design system.

   Conventions (follow these in every view, part 2 included):
   • Surfaces: `.panel` (workhorse) + `.panel-sub` (inset wells / toolbars).
   • Table headers: <Th> below — text-[11px] uppercase tracking-wider
     zinc-500 font-medium; cells: <Td> — py-2 px-3 text-[13px].
   • Data text: `.data-cell` / font-mono text-[13px] text-zinc-300.
   • Type badges: <TypeBadge> — mono 10px uppercase, 10% bg + 400 text.
   • Status: <StatusDot> — emerald / amber / red / zinc.
   • Accent color: emerald-400/500. Destructive: red-500.
   ═══════════════════════════════════════════════════════════════════════════ */

/* ── Value-type badge ──
   string→sky, number→amber, boolean→fuchsia, array→violet, object→emerald.
   Style: rounded border px-1.5 py-0.5 font-mono text-[10px] uppercase
   tracking-wide with 10% bg + 400 text of the color family. */
const TYPE_STYLES: Record<string, string> = {
  string: 'border-sky-400/25 bg-sky-400/10 text-sky-400',
  number: 'border-amber-400/25 bg-amber-400/10 text-amber-400',
  boolean: 'border-fuchsia-400/25 bg-fuchsia-400/10 text-fuchsia-400',
  array: 'border-violet-400/25 bg-violet-400/10 text-violet-400',
  object: 'border-emerald-400/25 bg-emerald-400/10 text-emerald-400',
  null: 'border-zinc-500/25 bg-zinc-500/10 text-zinc-400',
}

export function TypeBadge({ type, className }: { type: string; className?: string }) {
  return (
    <span
      className={cn(
        'inline-flex items-center rounded border px-1.5 py-0.5 font-mono text-[10px] uppercase tracking-wide',
        TYPE_STYLES[type] ?? 'border-zinc-500/25 bg-zinc-500/10 text-zinc-400',
        className,
      )}
    >
      {type}
    </span>
  )
}

/* ── Status dot — healthy | degraded | offline ── */
export type StatusLevel = 'healthy' | 'degraded' | 'unhealthy' | 'offline'

const DOT_STYLES: Record<StatusLevel, string> = {
  healthy: 'bg-emerald-500',
  degraded: 'bg-amber-500',
  unhealthy: 'bg-red-500',
  offline: 'bg-zinc-600',
}

export function StatusDot({ status, className }: { status: StatusLevel; className?: string }) {
  return (
    <span
      className={cn('inline-block size-2 shrink-0 rounded-full', DOT_STYLES[status] ?? 'bg-zinc-600', className)}
      aria-label={status}
    />
  )
}

/* ── Empty state — icon + title + hint + optional action ── */
export function EmptyState({
  icon,
  title,
  hint,
  action,
  className,
}: {
  icon: ReactNode
  title: string
  hint?: string
  action?: ReactNode
  className?: string
}) {
  return (
    <div className={cn('py-14 px-6 text-center', className)}>
      <div className="mx-auto mb-3 grid size-10 place-items-center rounded-md border border-zinc-800 bg-zinc-900/60 text-zinc-500">
        {icon}
      </div>
      <h3 className="text-sm font-medium text-zinc-200">{title}</h3>
      {hint && <p className="mt-1 text-xs text-zinc-500">{hint}</p>}
      {action && <div className="mt-4 flex justify-center">{action}</div>}
    </div>
  )
}

/* ── Panel header — title + optional meta/actions strip inside a .panel ── */
export function PanelHeader({
  title,
  meta,
  actions,
  className,
}: {
  title: ReactNode
  meta?: ReactNode
  actions?: ReactNode
  className?: string
}) {
  return (
    <div
      className={cn(
        'flex flex-wrap items-center gap-x-3 gap-y-1.5 border-b border-zinc-800 px-4 py-2.5',
        className,
      )}
    >
      <h3 className="text-xs font-medium uppercase tracking-wider text-zinc-400">{title}</h3>
      {meta && <div className="flex items-center gap-2 text-[11px] text-zinc-500">{meta}</div>}
      {actions && <div className="ml-auto flex items-center gap-2">{actions}</div>}
    </div>
  )
}

/* ── DataTable helpers ──
   th: text-[11px] uppercase tracking-wider zinc-500 font-medium
   td: py-2 px-3 text-[13px] */

export function Th({ className, children }: { className?: string; children?: ReactNode }) {
  return (
    <th
      className={cn(
        'h-9 px-3 text-left align-middle text-[11px] font-medium uppercase tracking-wider text-zinc-500',
        className,
      )}
    >
      {children}
    </th>
  )
}

export function Td({ className, children }: { className?: string; children?: ReactNode }) {
  return <td className={cn('px-3 py-2 align-middle text-[13px]', className)}>{children}</td>
}

/** Render a stored value for display, truncating long JSON. */
export function ValuePreview({
  value,
  type,
  max = 48,
  className,
}: {
  value: unknown
  type: string
  max?: number
  className?: string
}) {
  if (type === 'string') {
    const s = String(value)
    return <span className={cn('font-mono text-[13px] text-zinc-300', className)}>{truncate(s, max)}</span>
  }
  if (type === 'boolean') {
    return <span className={cn('font-mono text-[13px] text-fuchsia-400', className)}>{String(value)}</span>
  }
  if (type === 'number') {
    return <span className={cn('font-mono text-[13px] text-amber-400', className)}>{String(value)}</span>
  }
  const json = JSON.stringify(value)
  return <span className={cn('font-mono text-[13px] text-zinc-500', className)}>{truncate(json, max)}</span>
}

function truncate(s: string, max: number) {
  if (s.length <= max) return s
  return s.slice(0, max) + '…'
}

export function formatBytes(bytes: number) {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(2)} MB`
  return `${(bytes / 1024 / 1024 / 1024).toFixed(2)} GB`
}

export function timeAgo(iso: string) {
  const diff = Date.now() - new Date(iso).getTime()
  const s = Math.floor(diff / 1000)
  if (s < 60) return `${s}s ago`
  const m = Math.floor(s / 60)
  if (m < 60) return `${m}m ago`
  const h = Math.floor(m / 60)
  if (h < 24) return `${h}h ago`
  const d = Math.floor(h / 24)
  if (d < 30) return `${d}d ago`
  return new Date(iso).toLocaleDateString()
}

export function maskKey(key: string) {
  if (key.length <= 16) return key
  return `${key.slice(0, 12)}…${key.slice(-4)}`
}

/**
 * Backoff for durable:false retries. The server attaches Telegram's own
 * throttle hint (`throttle.retryAfterSecs`) to durable:false responses —
 * sleeping PAST the live window beats a blind fixed cadence: a blind retry
 * fired into a live window re-violates the chat's limit (EXTENDING the
 * window) and burns another full 22-25s server gate cycle. Falls back to the
 * fixed cadence when no hint is present; capped at 30s so a pathological
 * window can never freeze the UI action forever.
 */
export function durableRetryWaitMs(
  baseMs: number,
  res: { throttle?: { retryAfterSecs?: number } } | null | undefined,
): number {
  const secs = Number(res?.throttle?.retryAfterSecs)
  if (Number.isFinite(secs) && secs > 0) {
    return Math.min(30_000, Math.max(baseMs, Math.ceil(secs * 1000) + 500))
  }
  return baseMs
}
