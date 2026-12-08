'use client'

import { useMemo, useState, type ReactNode } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import {
  CheckCircle2,
  Clock,
  Copy,
  Crown,
  Database,
  Eye,
  EyeOff,
  Gauge,
  KeyRound,
  Loader2,
  MoreHorizontal,
  Pencil,
  Plus,
  ShieldAlert,
  Trash2,
} from 'lucide-react'
import { useApi, type ApiKeyView } from '@/lib/api'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Checkbox } from '@/components/ui/checkbox'
import { Switch } from '@/components/ui/switch'
import { Separator } from '@/components/ui/separator'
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
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { PageHeader } from './shell'
import { EmptyState, PanelHeader, Td, maskKey, timeAgo } from './shared'
import { toast } from 'sonner'
import { cn } from '@/lib/utils'

/* ═══════════════════════════════════════════════════════════════════════════
   API KEYS — scoped, rate-limited, expiring Bearer tokens.

   Logic ported 1:1 from the v3 key system: list (['api-keys']), create
   (POST — returns the raw key ONCE, shown in a copy dialog), edit/rename
   (PATCH with the exact formToBody payload), revoke (DELETE + confirm).
   Presentation rebuilt in the dark panel-table design language.
   ═══════════════════════════════════════════════════════════════════════════ */

// ─── Scope metadata (exact v3 set) ───────────────────────────────────────────

const ALL_SCOPES = ['read', 'write', 'delete', 'files', 'collections', 'export'] as const
type ScopeName = (typeof ALL_SCOPES)[number]

const SCOPE_LABELS: Record<ScopeName, string> = {
  read: 'Read',
  write: 'Write',
  delete: 'Delete',
  files: 'Files',
  collections: 'Collections',
  export: 'Export',
}

const SCOPE_HINTS: Record<ScopeName, string> = {
  read: 'GET /v1/get, list, stats, logs',
  write: 'POST /v1/set',
  delete: 'DELETE /v1/delete',
  files: '/v1/files/* upload & download',
  collections: '/v1/collections/*',
  export: 'GET /v1/export',
}

/** Scope chip colors — 10% bg + 400 text, TypeBadge-style. */
const SCOPE_CHIP: Record<ScopeName, string> = {
  read: 'border-sky-400/25 bg-sky-400/10 text-sky-400',
  write: 'border-amber-400/25 bg-amber-400/10 text-amber-400',
  delete: 'border-red-400/25 bg-red-400/10 text-red-400',
  files: 'border-violet-400/25 bg-violet-400/10 text-violet-400',
  collections: 'border-fuchsia-400/25 bg-fuchsia-400/10 text-fuchsia-400',
  export: 'border-emerald-400/25 bg-emerald-400/10 text-emerald-400',
}

/**
 * Defensively default any missing v3 fields on an API key view. Old keys
 * created before scopes/rate-limits existed (or stale responses from a
 * pre-migration server) won't have these — treat them as full-access /
 * unlimited so the UI never crashes.
 */
function normalizeKey(k: ApiKeyView): ApiKeyView {
  return {
    ...k,
    scopes: Array.isArray(k.scopes) ? k.scopes : [],
    expiresAt: k.expiresAt ?? null,
    collectionAllowList: Array.isArray(k.collectionAllowList) ? k.collectionAllowList : [],
    rateLimitPerMin: k.rateLimitPerMin ?? null,
    rateLimitMbPerDay: k.rateLimitMbPerDay ?? null,
  }
}

// ─── Form state (ported verbatim) ────────────────────────────────────────────

interface KeyFormState {
  name: string
  scopes: ScopeName[]
  neverExpires: boolean
  expiresAt: string // datetime-local string
  collectionAllowList: string // comma-separated
  rateLimitPerMin: string // empty = unlimited
  rateLimitMbPerDay: string // empty = unlimited
}

const EMPTY_FORM: KeyFormState = {
  name: '',
  scopes: [],
  neverExpires: true,
  expiresAt: '',
  collectionAllowList: '',
  rateLimitPerMin: '',
  rateLimitMbPerDay: '',
}

function formFromKey(k: ApiKeyView): KeyFormState {
  let expiresAtLocal = ''
  if (k.expiresAt) {
    // Convert ISO to datetime-local value (YYYY-MM-DDTHH:MM)
    const d = new Date(k.expiresAt)
    if (!Number.isNaN(d.getTime())) {
      const pad = (n: number) => String(n).padStart(2, '0')
      expiresAtLocal = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`
    }
  }
  return {
    name: k.name,
    scopes: k.scopes.filter((s): s is ScopeName => (ALL_SCOPES as readonly string[]).includes(s)),
    neverExpires: !k.expiresAt,
    expiresAt: expiresAtLocal,
    collectionAllowList: k.collectionAllowList.join(', '),
    rateLimitPerMin: k.rateLimitPerMin ? String(k.rateLimitPerMin) : '',
    rateLimitMbPerDay: k.rateLimitMbPerDay ? String(k.rateLimitMbPerDay) : '',
  }
}

function formToBody(f: KeyFormState, _isUpdate: boolean): Record<string, unknown> {
  const body: Record<string, unknown> = { name: f.name.trim() || 'new-key' }
  body.scopes = f.scopes
  body.expiresAt = f.neverExpires || !f.expiresAt ? null : new Date(f.expiresAt).toISOString()
  body.collectionAllowList = f.collectionAllowList
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
  body.rateLimitPerMin = f.rateLimitPerMin ? Number(f.rateLimitPerMin) : null
  body.rateLimitMbPerDay = f.rateLimitMbPerDay ? Number(f.rateLimitMbPerDay) : null
  return body
}

function isExpired(k: ApiKeyView): boolean {
  if (!k.expiresAt) return false
  const t = Date.parse(k.expiresAt)
  return !Number.isNaN(t) && Date.now() > t
}

function isLimited(k: ApiKeyView): boolean {
  return !!(k.rateLimitPerMin || k.rateLimitMbPerDay)
}

const inputCls =
  'h-8 border-zinc-800 bg-[#0c0c0f] font-mono text-[13px] text-zinc-200 placeholder:text-zinc-600 focus:border-emerald-400/40'
const labelCls = 'text-[11px] font-medium uppercase tracking-wider text-zinc-500'

// ─── Scope checkbox grid (dark panels) ───────────────────────────────────────

function ScopeCheckboxes({
  scopes,
  onChange,
}: {
  scopes: ScopeName[]
  onChange: (next: ScopeName[]) => void
}) {
  function toggle(s: ScopeName) {
    onChange(scopes.includes(s) ? scopes.filter((x) => x !== s) : [...scopes, s])
  }
  return (
    <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
      {ALL_SCOPES.map((s) => (
        <label
          key={s}
          htmlFor={`scope-${s}`}
          className="flex cursor-pointer items-start gap-2.5 rounded-md border border-zinc-800 bg-[#0c0c0f] p-2.5 transition-colors hover:border-zinc-700"
        >
          <Checkbox
            id={`scope-${s}`}
            checked={scopes.includes(s)}
            onCheckedChange={() => toggle(s)}
            className="mt-0.5"
            aria-label={SCOPE_LABELS[s]}
          />
          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-1.5">
              <span className={cn('rounded border px-1.5 py-px font-mono text-[9px] uppercase', SCOPE_CHIP[s])}>{s}</span>
              <span className="text-[13px] text-zinc-200">{SCOPE_LABELS[s]}</span>
            </div>
            <div className="mt-0.5 truncate font-mono text-[10px] text-zinc-600">{SCOPE_HINTS[s]}</div>
          </div>
        </label>
      ))}
    </div>
  )
}

// ─── The create/edit form (used inside Dialog) ──────────────────────────────

function ApiKeyForm({
  form,
  setForm,
  mode,
}: {
  form: KeyFormState
  setForm: (f: KeyFormState) => void
  mode: 'create' | 'edit'
}) {
  const update = (patch: Partial<KeyFormState>) => setForm({ ...form, ...patch })
  return (
    <div className="max-h-[60vh] space-y-4 overflow-y-auto scroll-slim pr-1">
      {/* Name */}
      <div className="space-y-1.5">
        <Label htmlFor="ak-name" className={labelCls}>
          Name
        </Label>
        <Input
          id="ak-name"
          value={form.name}
          onChange={(e) => update({ name: e.target.value })}
          placeholder="Production"
          className={inputCls}
          autoFocus={mode === 'create'}
        />
      </div>

      <Separator className="bg-zinc-800" />

      {/* Scopes */}
      <div className="space-y-2">
        <div className="flex items-center justify-between">
          <Label className={labelCls}>Scopes</Label>
          {form.scopes.length === 0 ? (
            <span className="inline-flex items-center gap-1 rounded border border-emerald-400/25 bg-emerald-400/10 px-1.5 py-0.5 font-mono text-[9px] uppercase text-emerald-400">
              <Crown className="size-2.5" /> Full access
            </span>
          ) : (
            <span className="font-mono text-[10px] text-zinc-600">{form.scopes.length} selected</span>
          )}
        </div>
        <ScopeCheckboxes scopes={form.scopes} onChange={(next) => update({ scopes: next })} />
        <p className="text-[11px] leading-relaxed text-zinc-500">
          Selecting nothing grants <strong className="text-emerald-400">full access</strong> (backward compatible).
          Pick specific scopes to limit what this key can do.
        </p>
      </div>

      <Separator className="bg-zinc-800" />

      {/* Expiry */}
      <div className="space-y-2">
        <div className="flex items-center justify-between">
          <Label className={labelCls}>Expiry</Label>
          <label className="flex cursor-pointer items-center gap-2">
            <span className="text-[11px] text-zinc-500">Never expires</span>
            <Switch
              checked={form.neverExpires}
              onCheckedChange={(v) => update({ neverExpires: v })}
              aria-label="Never expires"
            />
          </label>
        </div>
        {!form.neverExpires && (
          <Input
            type="datetime-local"
            value={form.expiresAt}
            onChange={(e) => update({ expiresAt: e.target.value })}
            className={cn(inputCls, '[color-scheme:dark]')}
          />
        )}
      </div>

      <Separator className="bg-zinc-800" />

      {/* Allowlists */}
      <div className="space-y-2">
        <Label htmlFor="ak-coll" className={labelCls}>
          Collection allowlist
        </Label>
        <Input
          id="ak-coll"
          value={form.collectionAllowList}
          onChange={(e) => update({ collectionAllowList: e.target.value })}
          placeholder="users, logs, sessions  (empty = all)"
          className={inputCls}
        />
        <p className="text-[11px] text-zinc-500">Comma-separated. Empty = access to all collections.</p>
      </div>

      <Separator className="bg-zinc-800" />

      {/* Rate limits */}
      <div className="grid grid-cols-2 gap-3">
        <div className="space-y-1.5">
          <Label htmlFor="ak-rpm" className={labelCls}>
            Req / min
          </Label>
          <Input
            id="ak-rpm"
            type="number"
            min={1}
            value={form.rateLimitPerMin}
            onChange={(e) => update({ rateLimitPerMin: e.target.value })}
            placeholder="∞"
            className={inputCls}
          />
        </div>
        <div className="space-y-1.5">
          <Label htmlFor="ak-mb" className={labelCls}>
            MB / day
          </Label>
          <Input
            id="ak-mb"
            type="number"
            min={1}
            value={form.rateLimitMbPerDay}
            onChange={(e) => update({ rateLimitMbPerDay: e.target.value })}
            placeholder="∞"
            className={inputCls}
          />
        </div>
      </div>
      <p className="text-[11px] text-zinc-500">Leave empty for unlimited. MB/day counts bytes written (UTC reset).</p>
    </div>
  )
}

// ─── Main view ───────────────────────────────────────────────────────────────

export function ApiKeysView() {
  const api = useApi()
  const qc = useQueryClient()

  const [createOpen, setCreateOpen] = useState(false)
  const [createForm, setCreateForm] = useState<KeyFormState>(EMPTY_FORM)
  const [createdKey, setCreatedKey] = useState<string | null>(null)
  const [creating, setCreating] = useState(false)

  const [editTarget, setEditTarget] = useState<ApiKeyView | null>(null)
  const [editForm, setEditForm] = useState<KeyFormState>(EMPTY_FORM)
  const [editOpen, setEditOpen] = useState(false)
  const [saving, setSaving] = useState(false)

  const [revokeTarget, setRevokeTarget] = useState<ApiKeyView | null>(null)
  const [revoking, setRevoking] = useState(false)
  /** Per-row reveal toggle — masked by default; the just-created key gets its
   *  own one-time dialog anyway. */
  const [revealedId, setRevealedId] = useState<string | null>(null)

  const { data, isLoading } = useQuery({
    queryKey: ['api-keys'],
    queryFn: () => api<{ apiKeys: ApiKeyView[] }>('/api/dashboard/api-keys'),
  })
  const keys = useMemo(() => (data?.apiKeys ?? []).map(normalizeKey), [data])

  async function copy(key: string) {
    await navigator.clipboard.writeText(key)
    toast.success('API key copied')
  }

  async function create() {
    if (!createForm.name.trim()) return
    setCreating(true)
    try {
      const res = await api<{ apiKey: ApiKeyView; durable?: boolean }>('/api/dashboard/api-keys', {
        method: 'POST',
        body: JSON.stringify(formToBody(createForm, false)),
      })
      setCreatedKey(res.apiKey.key)
      setCreateForm(EMPTY_FORM)
      setCreateOpen(false)
      qc.invalidateQueries({ queryKey: ['api-keys'] })
      // Honest durability reporting. NO client re-POST on durable:false — key
      // creation is NOT idempotent (a retry would mint a second key). The
      // server already waited (bounded 22s gate); the failure backstop
      // re-syncs automatically. The key itself is displayed either way (the
      // copy-once secret must be shown now).
      if (res.durable === false) {
        toast.warning('API key created — Telegram sync pending', {
          description: 'The key works on this server now; the backup will finish syncing automatically.',
        })
      } else {
        toast.success('API key created')
      }
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Create failed')
    } finally {
      setCreating(false)
    }
  }

  function openEdit(k: ApiKeyView) {
    const nk = normalizeKey(k)
    setEditTarget(nk)
    setEditForm(formFromKey(nk))
    setEditOpen(true)
  }

  async function saveEdit() {
    if (!editTarget) return
    setSaving(true)
    try {
      await api(`/api/dashboard/api-keys/${editTarget.id}`, {
        method: 'PATCH',
        body: JSON.stringify(formToBody(editForm, true)),
      })
      toast.success(`Updated "${editForm.name || editTarget.name}"`)
      setEditOpen(false)
      setEditTarget(null)
      qc.invalidateQueries({ queryKey: ['api-keys'] })
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Update failed')
    } finally {
      setSaving(false)
    }
  }

  async function confirmRevoke() {
    if (!revokeTarget) return
    setRevoking(true)
    try {
      await api(`/api/dashboard/api-keys/${revokeTarget.id}`, { method: 'DELETE' })
      toast.success(`Revoked "${revokeTarget.name}"`)
      setRevokeTarget(null)
      qc.invalidateQueries({ queryKey: ['api-keys'] })
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Revoke failed')
    } finally {
      setRevoking(false)
    }
  }

  return (
    <div>
      <PageHeader
        title="API Keys"
        description="Scoped, rate-limited, expiring bearer tokens for the CLI and REST API."
        actions={
          <Button
            size="sm"
            onClick={() => {
              setCreateForm(EMPTY_FORM)
              setCreateOpen(true)
            }}
            className="h-8 bg-emerald-500 text-emerald-950 hover:bg-emerald-400"
          >
            <Plus className="size-3.5" /> New key
          </Button>
        }
      />

      {/* Key security notice — inset strip, not a marketing banner. */}
      <div className="panel-sub mb-3 flex items-start gap-2.5 p-3">
        <ShieldAlert className="mt-0.5 size-3.5 shrink-0 text-emerald-400" />
        <p className="text-[11px] leading-relaxed text-zinc-400">
          Each key can be scoped to specific operations, restricted to certain collections, rate-limited, and set to
          expire. Keys with <strong className="text-emerald-400">no scopes</strong> selected have full access. New keys
          are shown <strong className="text-emerald-400">only once</strong> after creation.
        </p>
      </div>

      {/* ── Keys table ── */}
      <div className="panel">
        <PanelHeader title="Keys" meta={<span className="font-mono">{keys.length} total · {keys.filter((k) => !k.revoked).length} active</span>} />
        {isLoading ? (
          <div className="grid place-items-center py-16">
            <Loader2 className="size-5 animate-spin text-zinc-500" />
          </div>
        ) : keys.length === 0 ? (
          <EmptyState
            icon={<KeyRound className="size-5" />}
            title="No API keys yet"
            hint="Mint your first scoped bearer token for the CLI and REST API."
            action={
              <Button
                size="sm"
                onClick={() => {
                  setCreateForm(EMPTY_FORM)
                  setCreateOpen(true)
                }}
                className="bg-emerald-500 text-emerald-950 hover:bg-emerald-400"
              >
                <Plus className="size-3.5" /> New key
              </Button>
            }
          />
        ) : (
          <div className="max-h-[calc(100vh-22rem)] overflow-auto scroll-slim overscroll-contain">
            <table className="w-full border-collapse">
              <thead className="sticky top-0 z-10 bg-[#0c0c0f]">
                <tr className="border-b border-zinc-800">
                  <th className="h-9 px-3 text-left align-middle text-[11px] font-medium uppercase tracking-wider text-zinc-500">Name</th>
                  <th className="h-9 px-3 text-left align-middle text-[11px] font-medium uppercase tracking-wider text-zinc-500">Key</th>
                  <th className="h-9 px-3 text-left align-middle text-[11px] font-medium uppercase tracking-wider text-zinc-500">Scopes</th>
                  <th className="h-9 px-3 text-left align-middle text-[11px] font-medium uppercase tracking-wider text-zinc-500 hidden md:table-cell">Limits</th>
                  <th className="h-9 px-3 text-left align-middle text-[11px] font-medium uppercase tracking-wider text-zinc-500 hidden lg:table-cell">Last used</th>
                  <th className="h-9 px-3 text-left align-middle text-[11px] font-medium uppercase tracking-wider text-zinc-500">Status</th>
                  <th className="h-9 px-3 text-left align-middle text-[11px] font-medium uppercase tracking-wider text-zinc-500 hidden sm:table-cell">Created</th>
                  <th className="h-9 w-10 px-3 align-middle text-[11px] font-medium uppercase tracking-wider text-zinc-500" aria-label="Row actions" />
                </tr>
              </thead>
              <tbody>
                {keys.map((k) => (
                  <tr key={k.id} className="group border-b border-zinc-800/60 align-middle transition-colors hover:bg-zinc-900/50">
                    <Td className="max-w-32">
                      <div className="truncate text-[13px] font-medium text-zinc-100">{k.name}</div>
                      {k.collectionAllowList.length > 0 && (
                        <div className="mt-0.5 truncate font-mono text-[10px] text-zinc-600" title={k.collectionAllowList.join(', ')}>
                          {k.collectionAllowList.length} coll{k.collectionAllowList.length > 1 ? 's' : ''}
                        </div>
                      )}
                    </Td>
                    <Td>
                      <span className="flex items-center gap-1.5">
                        <span className={cn('font-mono text-[12px] break-all', revealedId === k.id ? 'text-zinc-200' : 'text-zinc-500')}>
                          {revealedId === k.id ? k.key : maskKey(k.key)}
                        </span>
                        <button
                          onClick={() => setRevealedId(revealedId === k.id ? null : k.id)}
                          className="grid size-6 shrink-0 place-items-center rounded text-zinc-600 opacity-60 transition-colors hover:text-zinc-200 group-hover:opacity-100"
                          aria-label={revealedId === k.id ? 'Hide key' : 'Reveal key'}
                          title={revealedId === k.id ? 'Hide key' : 'Reveal key'}
                        >
                          {revealedId === k.id ? <EyeOff className="size-3" /> : <Eye className="size-3" />}
                        </button>
                      </span>
                    </Td>
                    <Td className="max-w-[220px]">
                      <ScopesRow k={k} />
                    </Td>
                    <Td className="hidden md:table-cell">
                      <LimitsBadges k={k} />
                    </Td>
                    <Td className="hidden font-mono text-[12px] text-zinc-500 lg:table-cell">
                      {k.lastUsedAt ? timeAgo(k.lastUsedAt) : 'never'}
                    </Td>
                    <Td>
                      <StatusBadge k={k} />
                    </Td>
                    <Td className="hidden font-mono text-[12px] text-zinc-500 sm:table-cell">{timeAgo(k.createdAt)}</Td>
                    <Td className="text-right">
                      <DropdownMenu>
                        <DropdownMenuTrigger asChild>
                          <button
                            className="grid size-7 place-items-center rounded-md text-zinc-500 opacity-60 transition-colors hover:bg-zinc-800/60 hover:text-zinc-200 group-hover:opacity-100"
                            aria-label={`Row actions for ${k.name}`}
                          >
                            <MoreHorizontal className="size-4" />
                          </button>
                        </DropdownMenuTrigger>
                        <DropdownMenuContent align="end" className="w-44 border-zinc-800 bg-[#101013]">
                          <DropdownMenuItem
                            onSelect={() => void copy(k.key)}
                            className="text-zinc-300 focus:bg-zinc-800/60 focus:text-zinc-50"
                          >
                            <Copy className="size-4" /> Copy key
                          </DropdownMenuItem>
                          <DropdownMenuItem
                            onSelect={() => openEdit(k)}
                            disabled={k.revoked}
                            className="text-zinc-300 focus:bg-zinc-800/60 focus:text-zinc-50"
                          >
                            <Pencil className="size-4" /> Rename / edit
                          </DropdownMenuItem>
                          <DropdownMenuSeparator className="bg-zinc-800" />
                          <DropdownMenuItem
                            onSelect={() => setRevokeTarget(k)}
                            disabled={k.revoked}
                            className="text-red-400 focus:bg-red-500/10 focus:text-red-300"
                          >
                            <Trash2 className="size-4" /> Revoke
                          </DropdownMenuItem>
                        </DropdownMenuContent>
                      </DropdownMenu>
                    </Td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {/* ── Create dialog ── */}
      <Dialog open={createOpen} onOpenChange={setCreateOpen}>
        <DialogContent className="border-zinc-800 bg-[#101013] sm:max-w-lg">
          <DialogHeader>
            <DialogTitle className="text-zinc-100">New API key</DialogTitle>
            <DialogDescription className="text-zinc-500">
              Scope, rate-limit, and expire the key. You can edit these later.
            </DialogDescription>
          </DialogHeader>
          <ApiKeyForm form={createForm} setForm={setCreateForm} mode="create" />
          <DialogFooter>
            <Button
              variant="outline"
              onClick={() => setCreateOpen(false)}
              className="border-zinc-800 bg-transparent text-zinc-300 hover:bg-zinc-800/40"
            >
              Cancel
            </Button>
            <Button
              onClick={() => void create()}
              disabled={creating || !createForm.name.trim()}
              className="bg-emerald-500 text-emerald-950 hover:bg-emerald-400"
            >
              {creating ? <Loader2 className="size-4 animate-spin" /> : <Plus className="size-4" />} Generate
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* ── Edit dialog ── */}
      <Dialog open={editOpen} onOpenChange={(v) => { setEditOpen(v); if (!v) setEditTarget(null) }}>
        <DialogContent className="border-zinc-800 bg-[#101013] sm:max-w-lg">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2 text-zinc-100">
              <Pencil className="size-4 text-emerald-400" /> Edit &quot;{editTarget?.name}&quot;
            </DialogTitle>
            <DialogDescription className="text-zinc-500">
              Update scopes, expiry, allowlists, and rate limits.
            </DialogDescription>
          </DialogHeader>
          <ApiKeyForm form={editForm} setForm={setEditForm} mode="edit" />
          <DialogFooter>
            <Button
              variant="outline"
              onClick={() => {
                setEditOpen(false)
                setEditTarget(null)
              }}
              className="border-zinc-800 bg-transparent text-zinc-300 hover:bg-zinc-800/40"
            >
              Cancel
            </Button>
            <Button
              onClick={() => void saveEdit()}
              disabled={saving}
              className="bg-emerald-500 text-emerald-950 hover:bg-emerald-400"
            >
              {saving ? <Loader2 className="size-4 animate-spin" /> : <CheckCircle2 className="size-4" />} Save changes
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* ── Reveal newly created key — shown ONCE ── */}
      <Dialog open={!!createdKey} onOpenChange={(v) => !v && setCreatedKey(null)}>
        <DialogContent className="border-zinc-800 bg-[#101013] sm:max-w-md">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2 text-zinc-100">
              <KeyRound className="size-4 text-emerald-400" /> API key created
            </DialogTitle>
            <DialogDescription className="text-zinc-500">
              Copy it now — you won&apos;t see the full key again.
            </DialogDescription>
          </DialogHeader>
          <div className="rounded-md border border-emerald-400/30 bg-emerald-400/10 p-3">
            <code className="break-all font-mono text-[13px] text-emerald-400">{createdKey}</code>
          </div>
          <p className="text-[11px] leading-relaxed text-zinc-500">
            Store it in a password manager or your CLI config (<code className="font-mono">onyx login --key …</code>).
            The plaintext is never retrievable again — only its salted hash is kept.
          </p>
          <DialogFooter>
            <Button
              variant="outline"
              onClick={() => createdKey && void copy(createdKey)}
              className="border-zinc-800 bg-transparent text-zinc-300 hover:bg-zinc-800/40"
            >
              <Copy className="size-4" /> Copy
            </Button>
            <Button onClick={() => setCreatedKey(null)} className="bg-emerald-500 text-emerald-950 hover:bg-emerald-400">
              Done
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* ── Revoke confirm ── */}
      <AlertDialog open={!!revokeTarget} onOpenChange={(v) => !v && setRevokeTarget(null)}>
        <AlertDialogContent className="border-zinc-800 bg-[#101013]">
          <AlertDialogHeader>
            <AlertDialogTitle className="text-zinc-100">Revoke &quot;{revokeTarget?.name}&quot;?</AlertDialogTitle>
            <AlertDialogDescription className="text-zinc-500">
              Any CLI or API request using this key will immediately stop working. The key cannot be reactivated.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={revoking} className="border-zinc-800 bg-transparent text-zinc-300 hover:bg-zinc-800/40">
              Cancel
            </AlertDialogCancel>
            <AlertDialogAction onClick={() => void confirmRevoke()} disabled={revoking} className="bg-red-500 text-white hover:bg-red-600">
              {revoking ? <Loader2 className="size-4 animate-spin" /> : null} Revoke
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  )
}

// ─── Presentational helpers ─────────────────────────────────────────────────

function StatusBadge({ k }: { k: ApiKeyView }) {
  if (k.revoked) {
    return <span className="inline-flex items-center rounded border border-red-400/25 bg-red-400/10 px-1.5 py-0.5 font-mono text-[10px] uppercase tracking-wide text-red-400">revoked</span>
  }
  if (isExpired(k)) {
    return <span className="inline-flex items-center rounded border border-amber-400/25 bg-amber-400/10 px-1.5 py-0.5 font-mono text-[10px] uppercase tracking-wide text-amber-400">expired</span>
  }
  return (
    <span className="inline-flex items-center gap-1 rounded border border-emerald-400/25 bg-emerald-400/10 px-1.5 py-0.5 font-mono text-[10px] uppercase tracking-wide text-emerald-400">
      <CheckCircle2 className="size-2.5" /> active
    </span>
  )
}

function ScopesRow({ k }: { k: ApiKeyView }) {
  if (k.scopes.length === 0) {
    return (
      <span className="inline-flex items-center gap-1 rounded border border-emerald-400/25 bg-emerald-400/10 px-1.5 py-0.5 font-mono text-[10px] uppercase tracking-wide text-emerald-400">
        <Crown className="size-2.5" /> Full access
      </span>
    )
  }
  return (
    <div className="flex flex-wrap gap-1">
      {k.scopes.map((s) => (
        <span
          key={s}
          className={cn('inline-flex items-center rounded border px-1.5 py-0.5 font-mono text-[9px] uppercase tracking-wide', SCOPE_CHIP[s as ScopeName] ?? 'border-zinc-700 bg-zinc-800/40 text-zinc-400')}
        >
          {s}
        </span>
      ))}
    </div>
  )
}

function LimitsBadges({ k }: { k: ApiKeyView }) {
  const badges: ReactNode[] = []
  if (k.rateLimitPerMin) {
    badges.push(
      <span key="rpm" className="inline-flex items-center gap-1 font-mono text-[10px] text-zinc-500">
        <Gauge className="size-2.5" /> {k.rateLimitPerMin}/min
      </span>,
    )
  }
  if (k.rateLimitMbPerDay) {
    badges.push(
      <span key="mbd" className="inline-flex items-center gap-1 font-mono text-[10px] text-zinc-500">
        <Database className="size-2.5" /> {k.rateLimitMbPerDay}MB/day
      </span>,
    )
  }
  if (k.expiresAt) {
    const expired = isExpired(k)
    badges.push(
      <span key="exp" className={cn('inline-flex items-center gap-1 font-mono text-[10px]', expired ? 'text-amber-400' : 'text-zinc-500')}>
        <Clock className="size-2.5" /> {expired ? 'expired' : `exp ${new Date(k.expiresAt).toLocaleDateString()}`}
      </span>,
    )
  }
  if (badges.length === 0) {
    return <span className="font-mono text-[11px] text-zinc-600">{isLimited(k) ? '' : 'unlimited'}</span>
  }
  return <div className="flex flex-col gap-1">{badges}</div>
}
