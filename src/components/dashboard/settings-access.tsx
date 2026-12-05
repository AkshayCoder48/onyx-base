'use client'

import { useState } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import {
  Check,
  Copy,
  Eye,
  KeySquare,
  Loader2,
  PencilLine,
  Plus,
  ShieldCheck,
  Share2,
  Trash2,
} from 'lucide-react'
import { useApi, type ShareTokenView } from '@/lib/api'
import { useOnyxBase } from '@/lib/store'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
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
import { EmptyState, PanelHeader, timeAgo } from './shared'
import { toast } from 'sonner'
import { cn } from '@/lib/utils'

/* ═══════════════════════════════════════════════════════════════════════════
   SETTINGS · ACCESS — the old public-token view, folded in 1:1 (query key stays
   ['share-tokens']; create/revoke/list logic and the exact POST body are
   unchanged). Renders inside the Settings tab frame.
   ═══════════════════════════════════════════════════════════════════════════ */

const MODE_LABEL: Record<ShareTokenView['mode'], string> = {
  read: 'Read-only',
  write: 'Write-only',
  readwrite: 'Read + Write',
}

const MODE_STYLE: Record<ShareTokenView['mode'], string> = {
  read: 'border-sky-400/25 bg-sky-400/10 text-sky-400',
  write: 'border-amber-400/25 bg-amber-400/10 text-amber-400',
  readwrite: 'border-emerald-400/25 bg-emerald-400/10 text-emerald-400',
}

export function AccessTab() {
  const api = useApi()
  const qc = useQueryClient()
  const setView = useOnyxBase((s) => s.setView)

  const [createOpen, setCreateOpen] = useState(false)
  const [deleteTarget, setDeleteTarget] = useState<ShareTokenView | null>(null)
  const [deleting, setDeleting] = useState(false)
  const [copiedId, setCopiedId] = useState<string | null>(null)

  // Create-form state (exact same fields as the old token view)
  const [fKey, setFKey] = useState('')
  const [fCollection, setFCollection] = useState('default')
  const [fMode, setFMode] = useState<ShareTokenView['mode']>('read')
  const [fLabel, setFLabel] = useState('')
  const [fTtl, setFTtl] = useState('')
  const [fLimit, setFLimit] = useState('30')
  const [fOps, setFOps] = useState<{ set: boolean; incr: boolean; append: boolean }>({
    set: true,
    incr: true,
    append: false,
  })
  const [fMaxLen, setFMaxLen] = useState('4096')
  const [fIncrMin, setFIncrMin] = useState('')
  const [fIncrMax, setFIncrMax] = useState('')
  const [creating, setCreating] = useState(false)

  const { data, isLoading } = useQuery({
    queryKey: ['share-tokens'],
    queryFn: () => api<{ shareTokens: ShareTokenView[] }>('/api/dashboard/share-tokens'),
  })
  const tokens = (data?.shareTokens ?? []).filter((t) => !t.revoked)

  function resetForm() {
    setFKey('')
    setFCollection('default')
    setFMode('read')
    setFLabel('')
    setFTtl('')
    setFLimit('30')
    setFOps({ set: true, incr: true, append: false })
    setFMaxLen('4096')
    setFIncrMin('')
    setFIncrMax('')
  }

  async function create() {
    if (!fKey.trim()) {
      toast.error('Key is required')
      return
    }
    setCreating(true)
    try {
      const allowedOps = (['set', 'incr', 'append'] as const).filter((o) => fOps[o])
      const body: Record<string, unknown> = {
        key: fKey.trim(),
        collection: fCollection.trim() || 'default',
        mode: fMode,
        label: fLabel.trim() || undefined,
        rateLimitPerMin: fLimit.trim() ? Number(fLimit) : null,
        ttlMinutes: fTtl.trim() ? Number(fTtl) : null,
      }
      if (fMode !== 'read') {
        body.allowedOps = allowedOps
        body.maxValueLength = fMaxLen.trim() ? Number(fMaxLen) : null
        if (fIncrMin.trim()) body.incrMin = Number(fIncrMin)
        if (fIncrMax.trim()) body.incrMax = Number(fIncrMax)
      }
      await api('/api/dashboard/share-tokens', {
        method: 'POST',
        body: JSON.stringify(body),
      })
      toast.success('Share token created')
      resetForm()
      setCreateOpen(false)
      qc.invalidateQueries({ queryKey: ['share-tokens'] })
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Create failed')
    } finally {
      setCreating(false)
    }
  }

  async function copy(text: string, id: string) {
    try {
      await navigator.clipboard.writeText(text)
      setCopiedId(id)
      toast.success('Copied to clipboard')
      setTimeout(() => setCopiedId(null), 1500)
    } catch {
      toast.error('Copy failed — select and copy manually')
    }
  }

  async function confirmDelete() {
    if (!deleteTarget) return
    setDeleting(true)
    try {
      await api(`/api/dashboard/share-tokens/${deleteTarget.id}`, { method: 'DELETE' })
      toast.success('Share token revoked')
      setDeleteTarget(null)
      qc.invalidateQueries({ queryKey: ['share-tokens'] })
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Revoke failed')
    } finally {
      setDeleting(false)
    }
  }

  const isWrite = fMode !== 'read'

  return (
    <div className="space-y-3">
      {/* Security note — why share tokens exist. */}
      <div className="panel-sub flex items-start gap-2.5 p-3">
        <ShieldCheck className="mt-0.5 size-3.5 shrink-0 text-emerald-400" />
        <p className="text-[11px] leading-relaxed text-zinc-400">
          <strong className="text-zinc-200">Never paste your master API key into public HTML.</strong> A share token is
          scoped to <strong className="text-zinc-200">one key only</strong>, can be read-only or write-only, has a
          per-IP rate limit and optional expiry, and can be revoked instantly. If it leaks, the worst case is one value
          gets exposed — you revoke and rotate.
        </p>
      </div>

      {/* Token list */}
      <div className="panel">
        <PanelHeader
          title="Share tokens"
          meta={<span className="font-mono">{tokens.length} active</span>}
          actions={
            <Button size="sm" onClick={() => setCreateOpen(true)} className="h-7 bg-emerald-500 text-[12px] text-emerald-950 hover:bg-emerald-400">
              <Plus className="size-3.5" /> New token
            </Button>
          }
        />
        {isLoading ? (
          <div className="grid place-items-center py-12">
            <Loader2 className="size-5 animate-spin text-zinc-500" />
          </div>
        ) : tokens.length === 0 ? (
          <EmptyState
            icon={<Share2 className="size-5" />}
            title="No share tokens yet"
            hint="Create one to expose a single key to public HTML safely."
            action={
              <Button size="sm" onClick={() => setCreateOpen(true)} className="bg-emerald-500 text-emerald-950 hover:bg-emerald-400">
                <Plus className="size-3.5" /> New share token
              </Button>
            }
          />
        ) : (
          <div className="divide-y divide-zinc-800/60">
            {tokens.map((t) => (
              <div key={t.id} className="space-y-2 px-4 py-3">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="min-w-0 truncate font-mono text-[13px] font-medium text-zinc-200">{t.key}</span>
                  <span className={cn('rounded border px-1.5 py-px font-mono text-[9px] uppercase tracking-wide', MODE_STYLE[t.mode])}>
                    {MODE_LABEL[t.mode]}
                  </span>
                  <span className="truncate font-mono text-[11px] text-zinc-600">{t.collection}/{t.key}</span>
                  <button
                    onClick={() => setDeleteTarget(t)}
                    className="ml-auto grid size-6 shrink-0 place-items-center rounded text-zinc-600 hover:bg-zinc-800/60 hover:text-red-400"
                    aria-label="Revoke token"
                  >
                    <Trash2 className="size-3.5" />
                  </button>
                </div>
                {t.label && (
                  <div className="flex items-center gap-1.5 text-[11px] text-zinc-500">
                    <PencilLine className="size-3" /> {t.label}
                  </div>
                )}
                <div className="flex flex-wrap items-center gap-x-3 gap-y-1 font-mono text-[10px] text-zinc-600">
                  {t.rateLimitPerMin && <span>{t.rateLimitPerMin} req/min per IP</span>}
                  {t.expiresAt && <span>expires {timeAgo(t.expiresAt)}</span>}
                  {isWriteMode(t) && <span>ops: {t.allowedOps.join(', ')}</span>}
                  {t.maxValueLength && isWriteMode(t) && <span>max {t.maxValueLength}B</span>}
                  <span>{t.lastUsedAt ? `last used ${timeAgo(t.lastUsedAt)}` : 'never used'}</span>
                  <span>created {timeAgo(t.createdAt)}</span>
                </div>
                {/* URL copy rows */}
                <div className="space-y-1.5">
                  {(t.mode === 'read' || t.mode === 'readwrite') && (
                    <UrlRow
                      icon={<Eye className="size-3" />}
                      label="GET"
                      url={t.readUrl}
                      copied={copiedId === t.id + '-r'}
                      onCopy={() => void copy(t.readUrl, t.id + '-r')}
                    />
                  )}
                  {(t.mode === 'write' || t.mode === 'readwrite') && (
                    <UrlRow
                      icon={<PencilLine className="size-3" />}
                      label="POST"
                      url={t.writeUrl}
                      copied={copiedId === t.id + '-w'}
                      onCopy={() => void copy(t.writeUrl, t.id + '-w')}
                    />
                  )}
                </div>
              </div>
            ))}
          </div>
        )}
      </div>

      {/* Link to the API Keys developer view */}
      <div className="panel-sub flex items-center gap-3 px-4 py-3">
        <KeySquare className="size-4 shrink-0 text-zinc-500" />
        <p className="min-w-0 flex-1 text-[12px] text-zinc-400">Scoped API keys (Bearer tokens for the CLI and REST API) live in the Developer section.</p>
        <button
          onClick={() => setView('api-keys')}
          className="shrink-0 font-mono text-[11px] text-emerald-400 hover:text-emerald-300"
        >
          API Keys →
        </button>
      </div>

      {/* ── Create dialog ── */}
      <Dialog open={createOpen} onOpenChange={(v) => { setCreateOpen(v); if (!v) resetForm() }}>
        <DialogContent className="max-h-[90vh] overflow-y-auto scroll-slim border-zinc-800 bg-[#101013] sm:max-w-lg">
          <DialogHeader>
            <DialogTitle className="text-zinc-100">New share token</DialogTitle>
            <DialogDescription className="text-zinc-500">
              Expose one key to public HTML without leaking your master API key.
            </DialogDescription>
          </DialogHeader>

          <div className="space-y-4 py-2">
            {/* Key + collection */}
            <div className="grid grid-cols-3 gap-2">
              <div className="col-span-2 space-y-1.5">
                <Label htmlFor="st-key" className="text-[11px] font-medium uppercase tracking-wider text-zinc-500">Key</Label>
                <Input
                  id="st-key"
                  value={fKey}
                  onChange={(e) => setFKey(e.target.value)}
                  placeholder="leaderboard"
                  className="h-8 border-zinc-800 bg-[#0c0c0f] font-mono text-[13px] text-zinc-200 placeholder:text-zinc-600 focus:border-emerald-400/40"
                  autoFocus
                />
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="st-col" className="text-[11px] font-medium uppercase tracking-wider text-zinc-500">Collection</Label>
                <Input
                  id="st-col"
                  value={fCollection}
                  onChange={(e) => setFCollection(e.target.value)}
                  placeholder="default"
                  className="h-8 border-zinc-800 bg-[#0c0c0f] font-mono text-[13px] text-zinc-200 placeholder:text-zinc-600 focus:border-emerald-400/40"
                />
              </div>
            </div>

            {/* Mode */}
            <div className="space-y-1.5">
              <Label className="text-[11px] font-medium uppercase tracking-wider text-zinc-500">Mode</Label>
              <div className="grid grid-cols-3 gap-2">
                {(['read', 'write', 'readwrite'] as const).map((m) => (
                  <button
                    key={m}
                    type="button"
                    onClick={() => setFMode(m)}
                    className={cn(
                      'h-8 rounded-md border text-[12px] font-medium transition-colors',
                      fMode === m
                        ? 'border-emerald-400/40 bg-emerald-400/10 text-emerald-400'
                        : 'border-zinc-800 text-zinc-500 hover:border-zinc-700 hover:text-zinc-300',
                    )}
                  >
                    {MODE_LABEL[m]}
                  </button>
                ))}
              </div>
            </div>

            {/* Label */}
            <div className="space-y-1.5">
              <Label htmlFor="st-label" className="text-[11px] font-medium uppercase tracking-wider text-zinc-500">Label (optional)</Label>
              <Input
                id="st-label"
                value={fLabel}
                onChange={(e) => setFLabel(e.target.value)}
                placeholder="Public leaderboard counter"
                className="h-8 border-zinc-800 bg-[#0c0c0f] text-[13px] text-zinc-200 placeholder:text-zinc-600 focus:border-emerald-400/40"
              />
            </div>

            {/* TTL + rate limit */}
            <div className="grid grid-cols-2 gap-2">
              <div className="space-y-1.5">
                <Label htmlFor="st-ttl" className="text-[11px] font-medium uppercase tracking-wider text-zinc-500">TTL (minutes, 0=never)</Label>
                <Input
                  id="st-ttl"
                  value={fTtl}
                  onChange={(e) => setFTtl(e.target.value.replace(/[^0-9]/g, ''))}
                  placeholder="0"
                  className="h-8 border-zinc-800 bg-[#0c0c0f] font-mono text-[13px] text-zinc-200 placeholder:text-zinc-600 focus:border-emerald-400/40"
                />
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="st-limit" className="text-[11px] font-medium uppercase tracking-wider text-zinc-500">Rate limit (req/min/IP, 0=∞)</Label>
                <Input
                  id="st-limit"
                  value={fLimit}
                  onChange={(e) => setFLimit(e.target.value.replace(/[^0-9]/g, ''))}
                  placeholder="30"
                  className="h-8 border-zinc-800 bg-[#0c0c0f] font-mono text-[13px] text-zinc-200 placeholder:text-zinc-600 focus:border-emerald-400/40"
                />
              </div>
            </div>

            {/* Write-specific options */}
            {isWrite && (
              <div className="panel-sub space-y-3 p-3">
                <div className="font-mono text-[10px] font-medium uppercase tracking-wider text-zinc-500">Write options</div>
                {/* Allowed ops */}
                <div className="space-y-1.5">
                  <Label className="text-[11px] font-medium uppercase tracking-wider text-zinc-500">Allowed operations</Label>
                  <div className="flex flex-wrap gap-2">
                    {(['set', 'incr', 'append'] as const).map((o) => (
                      <button
                        key={o}
                        type="button"
                        onClick={() => setFOps((p) => ({ ...p, [o]: !p[o] }))}
                        className={cn(
                          'h-7 rounded-md border px-3 font-mono text-[11px] transition-colors',
                          fOps[o]
                            ? 'border-emerald-400/40 bg-emerald-400/10 text-emerald-400'
                            : 'border-zinc-800 text-zinc-500 hover:border-zinc-700 hover:text-zinc-300',
                        )}
                      >
                        {fOps[o] && <Check className="mr-1 inline size-3" />}
                        {o}
                      </button>
                    ))}
                  </div>
                </div>
                {/* Max value length */}
                <div className="space-y-1.5">
                  <Label htmlFor="st-maxlen" className="text-[11px] font-medium uppercase tracking-wider text-zinc-500">Max value length (bytes, 0=∞)</Label>
                  <Input
                    id="st-maxlen"
                    value={fMaxLen}
                    onChange={(e) => setFMaxLen(e.target.value.replace(/[^0-9]/g, ''))}
                    placeholder="4096"
                    className="h-8 border-zinc-800 bg-[#0c0c0f] font-mono text-[13px] text-zinc-200 placeholder:text-zinc-600 focus:border-emerald-400/40"
                  />
                </div>
                {/* Incr bounds */}
                {fOps.incr && (
                  <div className="grid grid-cols-2 gap-2">
                    <div className="space-y-1.5">
                      <Label htmlFor="st-imin" className="text-[11px] font-medium uppercase tracking-wider text-zinc-500">Incr min (optional)</Label>
                      <Input
                        id="st-imin"
                        value={fIncrMin}
                        onChange={(e) => setFIncrMin(e.target.value.replace(/[^0-9-]/g, ''))}
                        placeholder="0"
                        className="h-8 border-zinc-800 bg-[#0c0c0f] font-mono text-[13px] text-zinc-200 placeholder:text-zinc-600 focus:border-emerald-400/40"
                      />
                    </div>
                    <div className="space-y-1.5">
                      <Label htmlFor="st-imax" className="text-[11px] font-medium uppercase tracking-wider text-zinc-500">Incr max (optional)</Label>
                      <Input
                        id="st-imax"
                        value={fIncrMax}
                        onChange={(e) => setFIncrMax(e.target.value.replace(/[^0-9]/g, ''))}
                        placeholder="1000000"
                        className="h-8 border-zinc-800 bg-[#0c0c0f] font-mono text-[13px] text-zinc-200 placeholder:text-zinc-600 focus:border-emerald-400/40"
                      />
                    </div>
                  </div>
                )}
              </div>
            )}

            {/* Live preview */}
            <div className="rounded-md border border-emerald-400/25 bg-emerald-400/10 p-3">
              <div className="mb-1.5 flex items-center gap-1.5 font-mono text-[10px] font-medium uppercase tracking-wider text-emerald-400">
                What goes in your HTML
              </div>
              <code className="block break-all font-mono text-[11px] text-zinc-300">
                {fMode === 'read' || fMode === 'readwrite' ? (
                  <>fetch(&apos;https://your-app/v1/share/<span className="text-emerald-400">st_…</span>&apos;)</>
                ) : (
                  <>fetch(&apos;https://your-app/v1/write/<span className="text-emerald-400">st_…</span>&apos;, &#123;method:&apos;POST&apos;, body:&#123;op:&apos;incr&apos;, amount:1&#125;&#125;)</>
                )}
              </code>
              <p className="mt-1.5 text-[10px] text-zinc-500">No API key. No bot token. Just the scoped token — safe to leak.</p>
            </div>
          </div>

          <DialogFooter>
            <Button variant="outline" onClick={() => setCreateOpen(false)} className="border-zinc-800 bg-transparent text-zinc-300 hover:bg-zinc-800/40">
              Cancel
            </Button>
            <Button onClick={() => void create()} disabled={creating || !fKey.trim()} className="bg-emerald-500 text-emerald-950 hover:bg-emerald-400">
              {creating ? <Loader2 className="size-4 animate-spin" /> : <Plus className="size-4" />} Create token
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* ── Revoke confirm ── */}
      <AlertDialog open={!!deleteTarget} onOpenChange={(v) => !v && setDeleteTarget(null)}>
        <AlertDialogContent className="border-zinc-800 bg-[#101013]">
          <AlertDialogHeader>
            <AlertDialogTitle className="text-zinc-100">Revoke this share token?</AlertDialogTitle>
            <AlertDialogDescription className="text-zinc-500">
              The public URL <span className="font-mono text-zinc-300">{deleteTarget?.token.slice(0, 16)}…</span> will stop working
              immediately. Any HTML still using it will get a 404. This cannot be undone — you&apos;d create a new token
              and update your HTML.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={deleting} className="border-zinc-800 bg-transparent text-zinc-300 hover:bg-zinc-800/40">
              Cancel
            </AlertDialogCancel>
            <AlertDialogAction onClick={() => void confirmDelete()} disabled={deleting} className="bg-red-500 text-white hover:bg-red-600">
              {deleting ? <Loader2 className="size-4 animate-spin" /> : null} Revoke
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  )
}

function isWriteMode(t: ShareTokenView) {
  return t.mode === 'write' || t.mode === 'readwrite'
}

function UrlRow({
  icon,
  label,
  url,
  copied,
  onCopy,
}: {
  icon: React.ReactNode
  label: string
  url: string
  copied: boolean
  onCopy: () => void
}) {
  return (
    <div className="flex items-center gap-2 rounded-md border border-zinc-800 bg-[#0c0c0f] px-2 py-1.5">
      <span className="flex w-12 shrink-0 items-center gap-1 font-mono text-[10px] font-semibold uppercase text-zinc-600">
        {icon} {label}
      </span>
      <code className="min-w-0 flex-1 truncate font-mono text-[11px] text-zinc-400">{url}</code>
      <button
        onClick={onCopy}
        className="grid size-6 shrink-0 place-items-center rounded text-zinc-500 hover:text-emerald-400"
        aria-label={`Copy ${label} URL`}
      >
        {copied ? <Check className="size-3 text-emerald-400" /> : <Copy className="size-3" />}
      </button>
    </div>
  )
}
