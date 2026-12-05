'use client'

import { useMemo } from 'react'
import { useQuery } from '@tanstack/react-query'
import { Download, Gauge, HardDrive, Loader2 } from 'lucide-react'
import { useApi, type FileView, type StatsView } from '@/lib/api'
import { PageHeader } from './shell'
import { EmptyState, PanelHeader, Td, formatBytes, timeAgo } from './shared'
import { cn } from '@/lib/utils'

/* ═══════════════════════════════════════════════════════════════════════════
   USAGE — storage analytics derived from REAL metadata only:
   /api/dashboard/stats (['stats']) + /api/files (['files']). Totals, type
   distribution (pure div bars — no chart lib), largest files, recent uploads.
   ═══════════════════════════════════════════════════════════════════════════ */

/** The same mime-family bucketing the Files view filters on. */
function familyOf(f: FileView): string {
  const mime = f.mimeType || ''
  const ext = f.fileName.split('.').pop()?.toLowerCase() ?? ''
  if (mime.startsWith('image/') || ['png', 'jpg', 'jpeg', 'gif', 'webp', 'svg', 'bmp', 'ico'].includes(ext)) return 'images'
  if (mime.startsWith('video/') || ['mp4', 'mov', 'avi', 'mkv', 'webm', 'flv'].includes(ext)) return 'video'
  if (mime.startsWith('audio/') || ['mp3', 'wav', 'flac', 'ogg', 'm4a', 'aac'].includes(ext)) return 'audio'
  if (['zip', 'rar', '7z', 'tar', 'gz', 'bz2', 'xz'].includes(ext)) return 'archives'
  if (['txt', 'md', 'pdf', 'doc', 'docx', 'rtf', 'json', 'xml', 'yaml', 'yml'].includes(ext) || mime.startsWith('text/') || mime === 'application/pdf') return 'docs'
  return 'other'
}

const FAMILY_ORDER = ['images', 'video', 'audio', 'docs', 'archives', 'other']

/** A file icon color per family (matches the Files table family chips). */
const FAMILY_SWATCH: Record<string, string> = {
  images: 'text-sky-400',
  video: 'text-violet-400',
  audio: 'text-fuchsia-400',
  docs: 'text-emerald-400',
  archives: 'text-amber-400',
  other: 'text-zinc-400',
}

export function UsageView() {
  const api = useApi()
  const { data: stats } = useQuery({
    queryKey: ['stats'],
    queryFn: () => api<StatsView>('/api/dashboard/stats'),
  })
  const { data: filesData, isLoading } = useQuery({
    queryKey: ['files'],
    queryFn: () => api<{ files: FileView[]; maxFileSize: number; maxFileUploadBytes: number }>('/api/files'),
  })

  const files = useMemo(() => filesData?.files ?? [], [filesData])

  /* ── Derived aggregates (pure client math over real metadata) ── */
  const totalBytes = files.reduce((s, f) => s + f.size, 0)
  const avgBytes = files.length > 0 ? Math.round(totalBytes / files.length) : 0
  const largest = files.length > 0 ? files.reduce((a, b) => (b.size > a.size ? b : a)) : null
  const totalDownloads = files.reduce((s, f) => s + f.downloads, 0)

  const byFamily = useMemo(() => {
    const map = new Map<string, { count: number; bytes: number }>()
    for (const f of files) {
      const fam = familyOf(f)
      const cur = map.get(fam) ?? { count: 0, bytes: 0 }
      cur.count++
      cur.bytes += f.size
      map.set(fam, cur)
    }
    return map
  }, [files])
  const maxFamilyCount = Math.max(1, ...[...byFamily.values()].map((v) => v.count))
  const maxFamilyBytes = Math.max(1, ...[...byFamily.values()].map((v) => v.bytes))

  const largest10 = useMemo(() => [...files].sort((a, b) => b.size - a.size).slice(0, 10), [files])
  const recent = useMemo(
    () =>
      [...files]
        .sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime())
        .slice(0, 8),
    [files],
  )

  if (isLoading) {
    return (
      <div>
        <PageHeader title="Usage" description="Storage and bandwidth usage across your files." />
        <div className="grid place-items-center py-16">
          <Loader2 className="size-5 animate-spin text-zinc-500" />
        </div>
      </div>
    )
  }

  const cards = [
    { label: 'Files', value: String(files.length), icon: HardDrive },
    { label: 'Total size', value: formatBytes(totalBytes), icon: Gauge },
    { label: 'Avg file size', value: files.length > 0 ? formatBytes(avgBytes) : '—', icon: Gauge },
    { label: 'Downloads', value: String(totalDownloads), icon: Download },
  ]

  return (
    <div>
      <PageHeader
        title="Usage"
        description="Storage usage derived from your real file metadata — sizes, families, and download counts."
      />

      {/* ── Stat cards ── */}
      <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
        {cards.map((c) => (
          <div key={c.label} className="panel px-4 py-3">
            <div className="flex items-center justify-between">
              <span className="text-xs uppercase tracking-wider text-zinc-500">{c.label}</span>
              <c.icon className="size-3.5 text-zinc-600" />
            </div>
            <div className="mt-1 font-mono text-2xl leading-none tabular text-zinc-100">{c.value}</div>
          </div>
        ))}
      </div>

      <div className="mt-3 grid gap-3 lg:grid-cols-2">
        {/* ── Type distribution — pure div bars by count + bytes ── */}
        <div className="panel self-start">
          <PanelHeader title="Type distribution" meta={<span className="font-mono">{files.length} files · {formatBytes(totalBytes)}</span>} />
          {byFamily.size === 0 ? (
            <EmptyState icon={<Gauge className="size-5" />} title="No files yet" hint="Upload files to see the distribution." />
          ) : (
            <div className="space-y-3 px-4 py-3">
              {FAMILY_ORDER.filter((f) => byFamily.has(f)).map((fam) => {
                const v = byFamily.get(fam)!
                return (
                  <div key={fam}>
                    <div className="flex items-baseline justify-between gap-3">
                      <span className={cn('font-mono text-[12px] uppercase tracking-wide', FAMILY_SWATCH[fam])}>{fam}</span>
                      <span className="font-mono text-[11px] tabular text-zinc-500">
                        {v.count} file{v.count === 1 ? '' : 's'} · {formatBytes(v.bytes)}
                      </span>
                    </div>
                    {/* Count bar (emerald) + bytes bar (zinc) — both pure divs. */}
                    <div className="mt-1 space-y-1">
                      <div className="h-1.5 overflow-hidden rounded-full bg-zinc-800/70">
                        <div
                          className="h-full rounded-full bg-emerald-500"
                          style={{ width: `${Math.max(3, (v.count / maxFamilyCount) * 100)}%` }}
                          title={`${v.count} files`}
                        />
                      </div>
                      <div className="h-1 overflow-hidden rounded-full bg-zinc-800/70">
                        <div
                          className="h-full rounded-full bg-emerald-500/40"
                          style={{ width: `${Math.max(3, (v.bytes / maxFamilyBytes) * 100)}%` }}
                          title={formatBytes(v.bytes)}
                        />
                      </div>
                    </div>
                  </div>
                )
              })}
              <p className="pt-1 font-mono text-[10px] text-zinc-600">upper bar = file count · lower bar = bytes</p>
            </div>
          )}
        </div>

        {/* ── Largest files (top 10) ── */}
        <div className="panel self-start">
          <PanelHeader
            title="Largest files"
            meta={
              largest ? (
                <span className="font-mono">
                  biggest: {largest.fileName.length > 24 ? largest.fileName.slice(0, 24) + '…' : largest.fileName} · {formatBytes(largest.size)}
                </span>
              ) : undefined
            }
          />
          {largest10.length === 0 ? (
            <EmptyState icon={<HardDrive className="size-5" />} title="No files yet" />
          ) : (
            <div className="max-h-96 overflow-y-auto scroll-slim">
              <table className="w-full border-collapse">
                <thead className="sticky top-0 bg-[#0c0c0f]">
                  <tr className="border-b border-zinc-800">
                    <th className="h-8 px-3 text-left align-middle text-[10px] font-medium uppercase tracking-wider text-zinc-500">File</th>
                    <th className="h-8 px-3 text-right align-middle text-[10px] font-medium uppercase tracking-wider text-zinc-500">Size</th>
                    <th className="h-8 hidden px-3 text-right align-middle text-[10px] font-medium uppercase tracking-wider text-zinc-500 sm:table-cell">Dl</th>
                  </tr>
                </thead>
                <tbody>
                  {largest10.map((f) => (
                    <tr key={f.id} className="border-b border-zinc-800/60">
                      <Td className="max-w-0 truncate font-mono text-[12px] text-zinc-300">{f.fileName}</Td>
                      <Td className="text-right font-mono text-[12px] tabular text-zinc-200">{formatBytes(f.size)}</Td>
                      <Td className="hidden text-right font-mono text-[12px] tabular text-zinc-500 sm:table-cell">{f.downloads}</Td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      </div>

      <div className="mt-3 grid gap-3 lg:grid-cols-2">
        {/* ── Recent uploads ── */}
        <div className="panel self-start">
          <PanelHeader title="Recent uploads" meta={<span className="font-mono">last 8</span>} />
          {recent.length === 0 ? (
            <EmptyState icon={<HardDrive className="size-5" />} title="No uploads yet" />
          ) : (
            <div className="divide-y divide-zinc-800/60">
              {recent.map((f) => (
                <div key={f.id} className="flex items-center gap-3 px-4 py-2">
                  <span className={cn('size-1.5 shrink-0 rounded-full bg-zinc-700')} aria-hidden="true" />
                  <span className="min-w-0 flex-1 truncate font-mono text-[12px] text-zinc-300">{f.fileName}</span>
                  <span className="shrink-0 font-mono text-[11px] tabular text-zinc-500">{formatBytes(f.size)}</span>
                  <span className="hidden shrink-0 font-mono text-[11px] text-zinc-600 sm:block">{timeAgo(f.createdAt)}</span>
                </div>
              ))}
            </div>
          )}
        </div>

        {/* ── KV + records footprint (from ['stats']) ── */}
        <div className="panel self-start">
          <PanelHeader title="Data footprint" meta={<span className="font-mono">from stats</span>} />
          <div className="grid grid-cols-2 gap-3 px-4 py-3">
            <StatCell label="Records" value={stats ? String(stats.records) : '—'} />
            <StatCell label="Collections" value={stats ? String(stats.collections) : '—'} />
            <StatCell label="Indexed size" value={stats ? formatBytes(stats.storageBytes) : '—'} />
            <StatCell label="API requests" value={stats ? String(stats.logs) : '—'} />
          </div>
          <p className="border-t border-zinc-800/60 px-4 py-2 font-mono text-[10px] text-zinc-600">
            Indexed size covers KV record bytes; file bytes are counted above from the files index.
          </p>
        </div>
      </div>
    </div>
  )
}

function StatCell({ label, value }: { label: string; value: string }) {
  return (
    <div className="panel-sub px-3 py-2">
      <div className="text-[10px] uppercase tracking-wider text-zinc-500">{label}</div>
      <div className="mt-1 font-mono text-lg leading-none tabular text-zinc-100">{value}</div>
    </div>
  )
}
