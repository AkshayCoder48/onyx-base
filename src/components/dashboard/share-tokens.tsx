'use client'

import { useState } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import {
  Share2,
  Plus,
  Loader2,
  Copy,
  KeyRound,
  Ban,
  RotateCcw,
  Trash2,
  ShieldCheck,
  Eye,
  PencilLine,
  Timer,
  Activity,
} from 'lucide-react'
import { useApi, type ShareTokenView } from '@/lib/api'
import { useOnyxBase } from '@/lib/store'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Checkbox } from '@/components/ui/checkbox'
import { Badge } from '@/components/ui/badge'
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
   SHARE TOKENS — the V3 share-token dashboard.

   Complete management surface for the rebuilt token system:
     list (active/expired/revoked + permissions + usage + last-used)
     create (scope: key|collection|account · granular permissions · TTL ·
             rate limit · IP allowlist · write-op constraints)
     one-time plaintext reveal · rename · edit permissions/expiry ·
     revoke/activate · regenerate · hard delete.
   ═══════════════════════════════════════════════════════════════════════════ */

const PERMISSIONS: Array<{ key: string; label: string; hint: string }> = [
  { key: 'read', label: 'Read', hint: 'GET the value(s)' },
  { key: 'write', label: 'Write', hint: 'set — create data' },
  { key: 'update', label: 'Update', hint: 'incr / append — modify' },
  { key: 'delete', label: 'Delete', hint: 'delete keys' },
  { key: 'upload', label: 'Upload', hint: 'upload files' },
  { key: 'download', label: 'Download', hint: 'download files' },
  { key: 'manageCollections', label: 'Tables', hint: 'manage collections' },
  { key: 'full', label: 'Full access', hint: 'everything above' },
]

type Status = 'active' | 'expired' | 'revoked'

const STATUS_STYLE: Record<Status, string> = {
  active: 'border-emerald-400/25 bg-emerald-400/10 text-emerald-400',
  expired: 'border-amber-400/25 bg-amber-400/10 text-amber-400',
  revoked: 'border-zinc-500/25 bg-zinc-500/10 text-zinc-400',
}

interface OneTimeSecret {
  token: string
  readUrl: string
  writeUrl: string
}

export function ShareTokensView() {
  const api = useApi()
  const qc = useQueryClient()
  const setView = useOnyxBase((s) => s.setView)
  void setView

  const [createOpen, setCreateOpen] = useState(false)
  const [editTarget, setEditTarget] = useState<ShareTokenView | null>(null)
  const [deleteTarget, setDeleteTarget] = useState<ShareTokenView | null>(null)
  const [regenTarget, setRegenTarget] = useState<ShareTokenView | null>(null)
  const [oneTime, setOneTime] = useState<OneTimeSecret | null>(null)
  const [copied, setCopied] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)

  const { data, isLoading } = useQuery({
    queryKey: ['share-tokens'],
    queryFn: () =>
      api<{ shareTokens: ShareTokenView[]; summary: Record<string, number> }>(
        '/api/dashboard/share-tokens',
      ),
  })
  const tokens = data?.shareTokens ?? []
  const summary = data?.summary ?? { total: 0, active: 0, expired: 0, revoked: 0 }

  async function copy(text: string, id: string) {
    try {
      await navigator.clipboard.writeText(text)
      setCopied(id)
      toast.success('Copied')
      setTimeout(() => setCopied(null), 1500)
    } catch {
      toast.error('Copy failed — select and copy manually')
    }
  }

  async function patchToken(id: string, body: Record<string, unknown>, okMsg: string) {
    setBusy(true)
    try {
      const res = await api<{ token?: string; readUrl?: string; writeUrl?: string }>(
        `/api/dashboard/share-tokens/${id}`,
        { method: 'PATCH', body: JSON.stringify(body) },
      )
      if (res.token) {
        setOneTime({ token: res.token, readUrl: res.readUrl ?? '', writeUrl: res.writeUrl ?? '' })
      }
      toast.success(okMsg)
      qc.invalidateQueries({ queryKey: ['share-tokens'] })
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Update failed')
    } finally {
      setBusy(false)
    }
  }

  async function regenerate(t: ShareTokenView) {
    setBusy(true)
    try {
      const res = await api<{ token: string; readUrl: string; writeUrl: string }>(
        `/api/dashboard/share-tokens/${t.id}`,
        { method: 'POST' },
      )
      setRegenTarget(null)
      setOneTime({ token: res.token, readUrl: res.readUrl, writeUrl: res.writeUrl })
      qc.invalidateQueries({ queryKey: ['share-tokens'] })
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Regenerate failed')
    } finally {
      setBusy(false)
    }
  }

  async function hardDelete(t: ShareTokenView) {
    setBusy(true)
    try {
      await api(`/api/dashboard/share-tokens/${t.id}`, { method: 'DELETE' })
      toast.success('Token deleted')
      setDeleteTarget(null)
      qc.invalidateQueries({ queryKey: ['share-tokens'] })
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Delete failed')
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="space-y-4">
      {/* Header + summary cards */}
      <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
        {(
          [
            ['Total', summary.total, 'text-zinc-100'],
            ['Active', summary.active, 'text-emerald-400'],
            ['Expired', summary.expired, 'text-amber-400'],
            ['Revoked', summary.revoked, 'text-zinc-400'],
          ] as Array<[string, number, string]>
        ).map(([label, value, cls]) => (
          <div key={label} className="panel p-3">
            <div className="text-[10px] uppercase tracking-wider text-zinc-500">{label}</div>
            <div className={cn('font-display text-lg font-semibold', cls)}>{value}</div>
          </div>
        ))}
      </div>

      <div className="panel">
        <PanelHeader
          title="Share tokens"
          meta={<span className="font-mono">{tokens.length} total</span>}
          actions={
            <Button
              size="sm"
              onClick={() => setCreateOpen(true)}
              className="h-7 bg-emerald-500 text-[12px] text-emerald-950 hover:bg-emerald-400"
            >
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
            hint="Create a scoped, revocable token to expose data or accept writes from public HTML — never your master API key."
          />
        ) : (
          <div className="divide-y divide-zinc-800/70">
            {tokens.map((t) => {
              const status = (t.status ?? (t.revoked ? 'revoked' : 'active')) as Status
              const perms = t.permissions ?? {}
              const permList = perms.full
                ? 'full'
                : Object.entries(perms)
                    .filter(([, v]) => v === true)
                    .map(([k]) => k)
                    .join(', ') || 'none'
              return (
                <div key={t.id} className="group p-3">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="font-mono text-[12px] text-zinc-200">{t.tokenPrefix ?? (t.token ?? '').slice(0, 10)}…</span>
                    <Badge variant="outline" className={cn('h-5 px-1.5 text-[10px]', STATUS_STYLE[status])}>
                      {status}
                    </Badge>
                    <Badge variant="outline" className="h-5 px-1.5 text-[10px] text-zinc-400">
                      {t.scope ?? 'key'}: {t.collection}/{t.key || '*'}
                    </Badge>
                    {t.label && (
                      <span className="text-[11px] text-zinc-500">“{t.label}”</span>
                    )}
                    <span className="ml-auto flex items-center gap-1.5 text-[10px] text-zinc-500">
                      <Activity className="size-3" />
                      used {t.useCount ?? 0}×
                      {t.lastUsedAt ? ` · ${timeAgo(t.lastUsedAt)}` : ' · never'}
                    </span>
                  </div>
                  <div className="mt-1.5 flex flex-wrap items-center gap-x-3 gap-y-1 text-[10px] text-zinc-500">
                    <span>
                      <ShieldCheck className="mr-1 inline size-3" />
                      {permList}
                    </span>
                    {t.expiresAt && (
                      <span>
                        <Timer className="mr-1 inline size-3" />
                        expires {timeAgo(t.expiresAt).replace(' ago', '')} ago →
                        {new Date(t.expiresAt).toLocaleString()}
                      </span>
                    )}
                    {t.rateLimitPerMin && <span>{t.rateLimitPerMin}/min per IP</span>}
                    {t.ipAllowlist && t.ipAllowlist.length > 0 && <span>IPs: {t.ipAllowlist.join(', ')}</span>}
                    <span>created {timeAgo(t.createdAt)}</span>
                  </div>

                  {/* Actions */}
                  <div className="mt-2 flex flex-wrap gap-1.5">
                    <Button
                      variant="outline"
                      size="sm"
                      className="h-6 px-2 text-[11px]"
                      onClick={() =>
                        patchToken(t.id, { label: window.prompt('Rename token label:', t.label ?? '') ?? t.label ?? null }, 'Renamed')
                      }
                    >
                      <KeyRound className="size-3" /> Rename
                    </Button>
                    <Button
                      variant="outline"
                      size="sm"
                      className="h-6 px-2 text-[11px]"
                      onClick={() => setEditTarget(t)}
                    >
                      <PencilLine className="size-3" /> Edit
                    </Button>
                    <Button
                      variant="outline"
                      size="sm"
                      className="h-6 px-2 text-[11px]"
                      disabled={status === 'revoked'}
                      onClick={() => patchToken(t.id, { revoked: status === 'expired' }, 'Token revoked')}
                      hidden={status === 'revoked'}
                    >
                      <Ban className="size-3" /> Revoke
                    </Button>
                    {status === 'revoked' && (
                      <Button
                        variant="outline"
                        size="sm"
                        className="h-6 px-2 text-[11px]"
                        disabled={busy}
                        onClick={() => patchToken(t.id, { revoked: false }, 'Token re-activated')}
                      >
                        <ShieldCheck className="size-3" /> Activate
                      </Button>
                    )}
                    <Button
                      variant="outline"
                      size="sm"
                      className="h-6 px-2 text-[11px]"
                      onClick={() => setRegenTarget(t)}
                    >
                      <RotateCcw className="size-3" /> Regenerate
                    </Button>
                    <Button
                      variant="outline"
                      size="sm"
                      className="h-6 px-2 text-[11px] text-red-400 hover:bg-red-500/10"
                      onClick={() => setDeleteTarget(t)}
                    >
                      <Trash2 className="size-3" /> Delete
                    </Button>
                  </div>
                </div>
              )
            })}
          </div>
        )}
      </div>

      <p className="text-[10px] leading-relaxed text-zinc-600">
        Tokens are stored as SHA-256 hashes — the plaintext is shown exactly once (at creation or
        regeneration). Usage counters are per-instance. Public endpoints:{' '}
        <span className="font-mono">GET /v1/share/:token</span>,{' '}
        <span className="font-mono">POST /v1/write/:token</span> (set/incr/append/del with ?key= for
        wide-scoped tokens).
      </p>

      {/* One-time secret dialog */}
      <Dialog open={!!oneTime} onOpenChange={(v) => !v && setOneTime(null)}>
        <DialogContent className="max-w-lg border-zinc-800 bg-zinc-950">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2 font-display text-[14px] text-zinc-100">
              <ShieldCheck className="size-4 text-emerald-400" /> Copy your token now
            </DialogTitle>
            <DialogDescription className="text-[11px] text-zinc-500">
              It is stored as a hash and never shown again. Anyone with the string can use it until
              revoked or expired.
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-2">
            {oneTime && (
              <>
                <SecretRow
                  label="Token"
                  value={oneTime.token}
                  copied={copied === 'ot'}
                  onCopy={() => void copy(oneTime.token, 'ot')}
                />
                <SecretRow
                  label="Read URL"
                  value={oneTime.readUrl}
                  copied={copied === 'ot-r'}
                  onCopy={() => void copy(oneTime.readUrl, 'ot-r')}
                  icon={<Eye className="size-3" />}
                />
                <SecretRow
                  label="Write URL"
                  value={oneTime.writeUrl}
                  copied={copied === 'ot-w'}
                  onCopy={() => void copy(oneTime.writeUrl, 'ot-w')}
                  icon={<PencilLine className="size-3" />}
                />
              </>
            )}
          </div>
          <DialogFooter>
            <Button size="sm" className="h-7 bg-emerald-500 text-[12px] text-emerald-950 hover:bg-emerald-400" onClick={() => setOneTime(null)}>
              I saved it
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <CreateTokenDialog
        open={createOpen}
        onOpenChange={setCreateOpen}
        onCreated={(secret) => {
          setCreateOpen(false)
          setOneTime(secret)
          qc.invalidateQueries({ queryKey: ['share-tokens'] })
        }}
      />

      <EditTokenDialog
        target={editTarget}
        onClose={() => setEditTarget(null)}
        busy={busy}
        onSave={async (patch) => {
          await patchToken(editTarget!.id, patch, 'Token updated')
          setEditTarget(null)
        }}
      />

      {/* Regenerate confirm */}
      <AlertDialog open={!!regenTarget} onOpenChange={(v) => !v && setRegenTarget(null)}>
        <AlertDialogContent className="border-zinc-800 bg-zinc-950">
          <AlertDialogHeader>
            <AlertDialogTitle className="font-display text-[14px]">Rotate this token?</AlertDialogTitle>
            <AlertDialogDescription className="text-[11px]">
              The current string <span className="font-mono text-zinc-300">{regenTarget?.tokenPrefix}…</span>{' '}
              stops working immediately; a fresh one is issued with the same permissions.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel className="h-7 text-[12px]">Cancel</AlertDialogCancel>
            <AlertDialogAction
              className="h-7 bg-emerald-500 text-[12px] text-emerald-950 hover:bg-emerald-400"
              onClick={() => regenTarget && void regenerate(regenTarget)}
            >
              Rotate
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      {/* Hard delete confirm */}
      <AlertDialog open={!!deleteTarget} onOpenChange={(v) => !v && setDeleteTarget(null)}>
        <AlertDialogContent className="border-zinc-800 bg-zinc-950">
          <AlertDialogHeader>
            <AlertDialogTitle className="font-display text-[14px]">Delete this token record?</AlertDialogTitle>
            <AlertDialogDescription className="text-[11px]">
              Removes <span className="font-mono text-zinc-300">{deleteTarget?.tokenPrefix}…</span> from
              the list entirely (revocation keeps it listed). The token string itself stops working
              either way.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel className="h-7 text-[12px]">Cancel</AlertDialogCancel>
            <AlertDialogAction
              className="h-7 bg-red-500 text-[12px] text-red-50 hover:bg-red-400"
              onClick={() => deleteTarget && void hardDelete(deleteTarget)}
            >
              Delete
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  )
}

/* ─── One-time secret row ────────────────────────────────────────────────── */
function SecretRow({
  label,
  value,
  copied,
  onCopy,
  icon,
}: {
  label: string
  value: string
  copied: boolean
  onCopy: () => void
  icon?: React.ReactNode
}) {
  return (
    <div className="flex items-center gap-2 rounded-md border border-zinc-800 bg-zinc-900/60 px-2.5 py-2">
      <span className="w-16 shrink-0 text-[10px] uppercase tracking-wider text-zinc-500">{label}</span>
      {icon}
      <code className="flex-1 truncate font-mono text-[11px] text-zinc-200">{value}</code>
      <Button variant="ghost" size="sm" className="h-6 w-6 p-0" onClick={onCopy}>
        <Copy className={cn('size-3', copied ? 'text-emerald-400' : 'text-zinc-500')} />
      </Button>
    </div>
  )
}

/* ─── Create dialog (scope + permissions + constraints) ───────────────────── */
function CreateTokenDialog({
  open,
  onOpenChange,
  onCreated,
}: {
  open: boolean
  onOpenChange: (v: boolean) => void
  onCreated: (secret: OneTimeSecret) => void
}) {
  const api = useApi()
  const [busy, setBusy] = useState(false)
  const [fScope, setFScope] = useState<'key' | 'collection' | 'account'>('key')
  const [fCollection, setFCollection] = useState('default')
  const [fKey, setFKey] = useState('')
  const [fLabel, setFLabel] = useState('')
  const [fTtl, setFTtl] = useState('')
  const [fLimit, setFLimit] = useState('30')
  const [fIps, setFIps] = useState('')
  const [fMaxLen, setFMaxLen] = useState('')
  const [perms, setPerms] = useState<Record<string, boolean>>({ read: true })

  function reset() {
    setFScope('key')
    setFCollection('default')
    setFKey('')
    setFLabel('')
    setFTtl('')
    setFLimit('30')
    setFIps('')
    setFMaxLen('')
    setPerms({ read: true })
  }

  async function create() {
    if (fScope === 'key' && !fKey.trim()) {
      toast.error('A target key is required for key scope')
      return
    }
    if (fScope === 'collection' && !fCollection.trim()) {
      toast.error('A target collection is required')
      return
    }
    setBusy(true)
    try {
      const body: Record<string, unknown> = {
        scope: fScope,
        collection: fCollection.trim() || 'default',
        key: fKey.trim(),
        label: fLabel.trim() || null,
        permissions: perms,
        ...(fTtl.trim() ? { ttlMinutes: Number(fTtl) } : {}),
        ...(fLimit.trim() ? { rateLimitPerMin: Number(fLimit) } : {}),
        ...(fMaxLen.trim() ? { maxValueLength: Number(fMaxLen) } : {}),
        ...(fIps.trim()
          ? { ipAllowlist: fIps.split(/[,\s]+/).filter(Boolean) }
          : {}),
      }
      const res = await api<{ token: string; readUrl: string; writeUrl: string }>(
        '/api/dashboard/share-tokens',
        { method: 'POST', body: JSON.stringify(body) },
      )
      reset()
      onCreated({ token: res.token, readUrl: res.readUrl, writeUrl: res.writeUrl })
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Create failed')
    } finally {
      setBusy(false)
    }
  }

  return (
    <Dialog open={open} onOpenChange={(v) => { if (!v) reset(); onOpenChange(v) }}>
      <DialogContent className="max-w-lg border-zinc-800 bg-zinc-950">
        <DialogHeader>
          <DialogTitle className="font-display text-[14px] text-zinc-100">New share token</DialogTitle>
          <DialogDescription className="text-[11px] text-zinc-500">
            Scoped credential for public HTML/widgets — never expose your master key.
          </DialogDescription>
        </DialogHeader>
        <div className="space-y-3">
          <div className="grid grid-cols-3 gap-2">
            {(['key', 'collection', 'account'] as const).map((s) => (
              <button
                key={s}
                onClick={() => setFScope(s)}
                className={cn(
                  'rounded-md border px-2 py-1.5 text-[11px] transition-colors',
                  fScope === s
                    ? 'border-emerald-400/40 bg-emerald-400/10 text-emerald-400'
                    : 'border-zinc-800 bg-zinc-900/60 text-zinc-400 hover:text-zinc-200',
                )}
              >
                {s === 'key' ? 'One key' : s === 'collection' ? 'Whole table' : 'Whole account'}
              </button>
            ))}
          </div>
          {fScope !== 'account' && (
            <div className="grid grid-cols-2 gap-2">
              <div className="space-y-1">
                <Label className="text-[10px] uppercase tracking-wider text-zinc-500">Collection</Label>
                <Input
                  value={fCollection}
                  onChange={(e) => setFCollection(e.target.value)}
                  placeholder="default"
                  className="h-8 border-zinc-800 bg-zinc-900/60 text-[12px]"
                />
              </div>
              {fScope === 'key' && (
                <div className="space-y-1">
                  <Label className="text-[10px] uppercase tracking-wider text-zinc-500">Key</Label>
                  <Input
                    value={fKey}
                    onChange={(e) => setFKey(e.target.value)}
                    placeholder="leaderboard"
                    className="h-8 border-zinc-800 bg-zinc-900/60 text-[12px]"
                  />
                </div>
              )}
            </div>
          )}
          <div className="space-y-1">
            <Label className="text-[10px] uppercase tracking-wider text-zinc-500">Label (optional)</Label>
            <Input
              value={fLabel}
              onChange={(e) => setFLabel(e.target.value)}
              placeholder="Public leaderboard"
              className="h-8 border-zinc-800 bg-zinc-900/60 text-[12px]"
            />
          </div>
          <div>
            <Label className="mb-1.5 text-[10px] uppercase tracking-wider text-zinc-500">
              Permissions
            </Label>
            <div className="grid grid-cols-2 gap-1.5 sm:grid-cols-4">
              {PERMISSIONS.map((p) => (
                <label
                  key={p.key}
                  className="flex cursor-pointer items-center gap-1.5 rounded-md border border-zinc-800 bg-zinc-900/60 px-2 py-1.5"
                  title={p.hint}
                >
                  <Checkbox
                    checked={!!perms[p.key]}
                    onCheckedChange={(v) =>
                      setPerms((cur) => ({ ...cur, [p.key]: v === true }))
                    }
                  />
                  <span className="text-[11px] text-zinc-300">{p.label}</span>
                </label>
              ))}
            </div>
          </div>
          <div className="grid grid-cols-3 gap-2">
            <div className="space-y-1">
              <Label className="text-[10px] uppercase tracking-wider text-zinc-500">TTL (min)</Label>
              <Input value={fTtl} onChange={(e) => setFTtl(e.target.value)} placeholder="never" className="h-8 border-zinc-800 bg-zinc-900/60 text-[12px]" />
            </div>
            <div className="space-y-1">
              <Label className="text-[10px] uppercase tracking-wider text-zinc-500">Rate /min /IP</Label>
              <Input value={fLimit} onChange={(e) => setFLimit(e.target.value)} className="h-8 border-zinc-800 bg-zinc-900/60 text-[12px]" />
            </div>
            <div className="space-y-1">
              <Label className="text-[10px] uppercase tracking-wider text-zinc-500">Max value bytes</Label>
              <Input value={fMaxLen} onChange={(e) => setFMaxLen(e.target.value)} placeholder="none" className="h-8 border-zinc-800 bg-zinc-900/60 text-[12px]" />
            </div>
          </div>
          <div className="space-y-1">
            <Label className="text-[10px] uppercase tracking-wider text-zinc-500">IP allowlist (comma-separated)</Label>
            <Input value={fIps} onChange={(e) => setFIps(e.target.value)} placeholder="any" className="h-8 border-zinc-800 bg-zinc-900/60 text-[12px]" />
          </div>
        </div>
        <DialogFooter>
          <Button variant="outline" size="sm" className="h-7 text-[12px]" onClick={() => { reset(); onOpenChange(false) }}>
            Cancel
          </Button>
          <Button size="sm" className="h-7 bg-emerald-500 text-[12px] text-emerald-950 hover:bg-emerald-400" disabled={busy} onClick={() => void create()}>
            {busy && <Loader2 className="mr-1 size-3 animate-spin" />} Create token
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

/* ─── Edit dialog (rename + permissions + expiry + revocation) ───────────── */
function EditTokenDialog({
  target,
  onClose,
  busy,
  onSave,
}: {
  target: ShareTokenView | null
  onClose: () => void
  busy: boolean
  onSave: (patch: Record<string, unknown>) => Promise<void>
}) {
  const [label, setLabel] = useState('')
  const [ttl, setTtl] = useState('')
  const [perms, setPerms] = useState<Record<string, boolean>>({})
  const [revoked, setRevoked] = useState(false)
  const [inited, setInited] = useState<string | null>(null)

  if (target && inited !== target.id) {
    setInited(target.id)
    setLabel(target.label ?? '')
    setTtl(target.expiresAt ? String(Math.max(1, Math.round((new Date(target.expiresAt).getTime() - Date.now()) / 60000))) : '')
    setPerms(target.permissions ?? {})
    setRevoked(target.revoked)
  }

  async function save() {
    await onSave({
      label,
      permissions: perms,
      ...(ttl.trim() ? { ttlMinutes: Number(ttl) } : { ttlMinutes: 0 }),
      revoked,
    })
  }

  return (
    <Dialog open={!!target} onOpenChange={(v) => !v && onClose()}>
      <DialogContent className="max-w-lg border-zinc-800 bg-zinc-950">
        <DialogHeader>
          <DialogTitle className="font-display text-[14px] text-zinc-100">
            Edit {target?.tokenPrefix}…
          </DialogTitle>
          <DialogDescription className="text-[11px] text-zinc-500">
            {target?.scope ?? 'key'} scope · {target?.collection}/{target?.key || '*'}
          </DialogDescription>
        </DialogHeader>
        <div className="space-y-3">
          <div className="space-y-1">
            <Label className="text-[10px] uppercase tracking-wider text-zinc-500">Label</Label>
            <Input value={label} onChange={(e) => setLabel(e.target.value)} className="h-8 border-zinc-800 bg-zinc-900/60 text-[12px]" />
          </div>
          <div>
            <Label className="mb-1.5 text-[10px] uppercase tracking-wider text-zinc-500">Permissions</Label>
            <div className="grid grid-cols-2 gap-1.5 sm:grid-cols-4">
              {PERMISSIONS.map((p) => (
                <label key={p.key} className="flex cursor-pointer items-center gap-1.5 rounded-md border border-zinc-800 bg-zinc-900/60 px-2 py-1.5" title={p.hint}>
                  <Checkbox checked={!!perms[p.key]} onCheckedChange={(v) => setPerms((cur) => ({ ...cur, [p.key]: v === true }))} />
                  <span className="text-[11px] text-zinc-300">{p.label}</span>
                </label>
              ))}
            </div>
          </div>
          <div className="grid grid-cols-2 gap-2">
            <div className="space-y-1">
              <Label className="text-[10px] uppercase tracking-wider text-zinc-500">TTL (min, 0 = never)</Label>
              <Input value={ttl} onChange={(e) => setTtl(e.target.value)} className="h-8 border-zinc-800 bg-zinc-900/60 text-[12px]" />
            </div>
            <label className="mt-6 flex cursor-pointer items-center gap-2">
              <Checkbox checked={revoked} onCheckedChange={(v) => setRevoked(v === true)} />
              <span className="text-[11px] text-zinc-300">Revoked</span>
            </label>
          </div>
        </div>
        <DialogFooter>
          <Button variant="outline" size="sm" className="h-7 text-[12px]" onClick={onClose}>
            Cancel
          </Button>
          <Button size="sm" className="h-7 bg-emerald-500 text-[12px] text-emerald-950 hover:bg-emerald-400" disabled={busy} onClick={() => void save()}>
            Save
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
