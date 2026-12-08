'use client'

/**
 * Fusion Tools — the Tools navigation tab.
 *
 * One view with a left rail of feature tabs (Fetch, Scout, Sweep, Paste,
 * Vault, Snapshot, Recycle, Share, Compress, Inspector). Every panel calls
 * the real /api/fusion/* dispatch — no feature is a fake interface.
 */

import { useState } from 'react'
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query'
import {
  Link2, Search, Copy, Trash2, Recycle, Shield, History,
  Package, Eye, RefreshCw, Loader2, Plus, FileSearch, ScanSearch, KeySquare,
} from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Textarea } from '@/components/ui/textarea'
import { cn } from '@/lib/utils'
import { PanelHeader, Th, Td, EmptyState, formatBytes, timeAgo } from './shared'
import { useApi } from '@/lib/api'

type Tab = 'fetch' | 'scout' | 'sweep' | 'paste' | 'vault' | 'snapshot' | 'recycle' | 'share' | 'compress' | 'inspector'

const TABS: Array<{ key: Tab; label: string; icon: typeof Link2 }> = [
  { key: 'scout', label: 'Scout', icon: Search },
  { key: 'fetch', label: 'Fetch', icon: Link2 },
  { key: 'sweep', label: 'Sweep', icon: ScanSearch },
  { key: 'paste', label: 'Paste', icon: Copy },
  { key: 'vault', label: 'Vault', icon: KeySquare },
  { key: 'snapshot', label: 'Snapshot', icon: History },
  { key: 'recycle', label: 'Recycle', icon: Recycle },
  { key: 'share', label: 'Share', icon: Shield },
  { key: 'compress', label: 'Compress', icon: Package },
  { key: 'inspector', label: 'Inspector', icon: Eye },
]

export function FusionToolsView() {
  const [tab, setTab] = useState<Tab>('scout')
  return (
    <div className="mx-auto w-full max-w-[1200px] px-4 py-6 sm:px-6">
      <header className="mb-4">
        <h1 className="text-lg font-semibold text-zinc-100">Fusion tools</h1>
        <p className="mt-0.5 text-xs text-zinc-500">
          Scout search, Fetch imports, Sweep duplicates, Paste snippets, Vault secrets, Snapshots, Recycle, Share links, Compress and Inspector — all on the same storage engine.
        </p>
      </header>
      <div className="grid gap-4 lg:grid-cols-[190px_1fr]">
        <nav className="panel flex flex-row flex-wrap gap-1 p-2 lg:flex-col lg:gap-0.5">
          {TABS.map((t) => (
            <button
              key={t.key}
              onClick={() => setTab(t.key)}
              className={cn(
                'flex items-center gap-2 rounded px-2.5 py-1.5 text-left text-[13px] transition-colors',
                tab === t.key ? 'bg-zinc-800/60 text-zinc-100' : 'text-zinc-500 hover:bg-zinc-900/60 hover:text-zinc-300',
              )}
            >
              <t.icon className="size-3.5" />
              {t.label}
            </button>
          ))}
        </nav>
        <div className="min-w-0">
          {tab === 'scout' && <ScoutPanel />}
          {tab === 'fetch' && <FetchPanel />}
          {tab === 'sweep' && <SweepPanel />}
          {tab === 'paste' && <PastePanel />}
          {tab === 'vault' && <VaultPanel />}
          {tab === 'snapshot' && <SnapshotPanel />}
          {tab === 'recycle' && <RecyclePanel />}
          {tab === 'share' && <SharePanel />}
          {tab === 'compress' && <CompressPanel />}
          {tab === 'inspector' && <InspectorPanel />}
        </div>
      </div>
    </div>
  )
}

function useFusionPost() {
  const call = useApi()
  return {
    tools: (payload: Record<string, unknown>): Promise<Record<string, unknown>> =>
      call('/api/fusion/tools', { method: 'POST', body: JSON.stringify(payload) }),
    storage: (payload: Record<string, unknown>): Promise<Record<string, unknown>> =>
      call('/api/fusion/storage', { method: 'POST', body: JSON.stringify(payload) }),
    security: (payload: Record<string, unknown>): Promise<Record<string, unknown>> =>
      call('/api/fusion/security', { method: 'POST', body: JSON.stringify(payload) }),
  }
}

// ═══════════════════════ Scout ═════════════════════════════════════════════

interface ScoutHit {
  kind: string
  id: string
  title: string
  subtitle: string
  updatedAt: string
  score: number
}

function ScoutPanel() {
  const f = useFusionPost()
  const [q, setQ] = useState('')
  const [result, setResult] = useState<{ hits: ScoutHit[]; total: number; tookMs: number } | null>(null)
  const [busy, setBusy] = useState(false)

  async function run() {
    if (!q.trim()) return
    setBusy(true)
    try {
      setResult(await f.tools({ feature: 'scout', op: 'search', q }) as { hits: ScoutHit[]; total: number; tookMs: number })
    } finally {
      setBusy(false)
    }
  }

  return (
    <section className="panel">
      <PanelHeader title="Scout — unified search" meta={<span>keys · files · snippets · knowledge</span>} />
      <div className="flex gap-2 p-4">
        <Input
          value={q}
          onChange={(e) => setQ(e.target.value)}
          onKeyDown={(e) => e.key === 'Enter' && void run()}
          placeholder="Search everything…"
          className="flex-1"
        />
        <Button size="sm" onClick={() => void run()} disabled={busy || !q.trim()} className="gap-1">
          {busy ? <Loader2 className="size-3.5 animate-spin" /> : <FileSearch className="size-3.5" />} Search
        </Button>
      </div>
      {result && (
        <div className="border-t border-zinc-800">
          <div className="px-4 py-2 font-mono text-[11px] text-zinc-500">
            {result.total} hit(s) in {result.tookMs}ms
          </div>
          {result.hits.length === 0 ? (
            <EmptyState icon={<Search className="size-5" />} title="No matches" hint="Try a different query." />
          ) : (
            <table className="w-full">
              <tbody className="data-cell">
                {result.hits.map((h) => (
                  <tr key={`${h.kind}-${h.id}`} className="border-b border-zinc-800/60">
                    <Td className="py-2">
                      <span className="mr-2 rounded border border-zinc-700 bg-zinc-800/60 px-1.5 py-0.5 font-mono text-[9px] uppercase text-zinc-500">{h.kind}</span>
                      <span className="font-medium text-zinc-200">{h.title}</span>
                      <div className="text-[11px] text-zinc-600">{h.subtitle}</div>
                    </Td>
                    <Td className="text-right text-zinc-600">{timeAgo(h.updatedAt)}</Td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>
      )}
    </section>
  )
}

// ═══════════════════════ Fetch ═════════════════════════════════════════════

function FetchPanel() {
  const f = useFusionPost()
  const qc = useQueryClient()
  const [url, setUrl] = useState('')
  const [status, setStatus] = useState('')
  const history = useQuery({
    queryKey: ['fetch-history'],
    queryFn: async () => {
      const r = (await f.tools({ feature: 'fetch', op: 'history' })) as { history: Array<{ url: string; fileName: string; bytes: number; status: string; error: string | null; at: string }> }
      return r.history
    },
  })

  const run = useMutation({
    mutationFn: async () => (await f.tools({ feature: 'fetch', op: 'import', url })) as { ok?: boolean; error?: string; file?: { id: string; fileName: string; size: number } },
    onSuccess: (r) => {
      setStatus(r.ok ? 'ok' : r.error ?? 'failed')
      void qc.invalidateQueries({ queryKey: ['fetch-history'] })
    },
  })

  return (
    <section className="panel">
      <PanelHeader title="Fetch — URL import" meta={<span>SSRF-guarded · size-capped</span>} />
      <div className="space-y-3 p-4">
        <div className="flex gap-2">
          <Input value={url} onChange={(e) => setUrl(e.target.value)} placeholder="https://example.com/file.pdf" className="flex-1" />
          <Button size="sm" onClick={() => run.mutate()} disabled={!url.trim() || run.isPending} className="gap-1">
            {run.isPending ? <Loader2 className="size-3.5 animate-spin" /> : <Link2 className="size-3.5" />} Import
          </Button>
        </div>
        {status === 'ok' && <p className="text-[12px] text-emerald-400">Imported and stored.</p>}
        {status && status !== 'ok' && <p className="text-[12px] text-red-400">{status}</p>}
        <p className="text-[11px] leading-relaxed text-zinc-600">
          Private/loopback addresses are refused, redirects are re-validated, downloads are capped (20 MB default) and timed out. Imported files land in your normal file storage — import history is below.
        </p>
      </div>
      <div className="border-t border-zinc-800">
        {history.isLoading && <div className="p-4 text-center text-xs text-zinc-500">Loading…</div>}
        {!history.isLoading && (history.data ?? []).length === 0 ? (
          <EmptyState icon={<Link2 className="size-5" />} title="No imports yet" hint="Paste a URL above to fetch a file into storage." />
        ) : (
          <table className="w-full">
            <thead>
              <tr>
                <Th>URL</Th>
                <Th>File</Th>
                <Th>Size</Th>
                <Th>Status</Th>
                <Th>When</Th>
              </tr>
            </thead>
            <tbody className="data-cell">
              {(history.data ?? []).map((h, i) => (
                <tr key={i} className="border-b border-zinc-800/60">
                  <Td className="max-w-[280px] truncate text-zinc-400">{h.url}</Td>
                  <Td>{h.fileName || '—'}</Td>
                  <Td>{h.bytes ? formatBytes(h.bytes) : '—'}</Td>
                  <Td className={h.status === 'ok' ? 'text-emerald-400' : 'text-red-400'}>{h.status}</Td>
                  <Td className="text-zinc-600">{timeAgo(h.at)}</Td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>
    </section>
  )
}

// ═══════════════════════ Sweep ════════════════════════════════════════════

function SweepPanel() {
  const f = useFusionPost()
  const [result, setResult] = useState<{ groups: Array<Array<{ fileId: string; fileName: string; size: number; bucket: string | null }>>; potentialSavings: number; scanned: number } | null>(null)
  const [busy, setBusy] = useState(false)

  async function scan() {
    setBusy(true)
    try {
      setResult(await f.tools({ feature: 'sweep', op: 'scan' }) as { groups: Array<Array<{ fileId: string; fileName: string; size: number; bucket: string | null }>>; potentialSavings: number; scanned: number })
    } finally {
      setBusy(false)
    }
  }

  return (
    <section className="panel">
      <PanelHeader title="Sweep — duplicate detection" meta={<span>SHA-256 content hashes</span>} />
      <div className="space-y-3 p-4">
        <Button size="sm" onClick={() => void scan()} disabled={busy} className="gap-1">
          {busy ? <Loader2 className="size-3.5 animate-spin" /> : <ScanSearch className="size-3.5" />} Scan files
        </Button>
        {result && (
          <div className="text-[12px] text-zinc-400">
            Scanned {result.scanned} file(s) — {result.groups.length} duplicate group(s), {formatBytes(result.potentialSavings)} recoverable. Deletion happens from the Files view and always requires explicit confirmation — Sweep never auto-deletes.
          </div>
        )}
      </div>
      {result && result.groups.length > 0 && (
        <div className="border-t border-zinc-800 p-4">
          <div className="space-y-3">
            {result.groups.map((g, i) => (
              <div key={i} className="rounded border border-zinc-800 bg-zinc-950/40 p-3">
                <div className="mb-1 font-mono text-[11px] text-zinc-500">{g.length} copies · {formatBytes(g[0]!.size)} each</div>
                {g.map((f) => (
                  <div key={f.fileId} className="flex items-center gap-2 text-[12px] text-zinc-400">
                    <Trash2 className="size-3 text-zinc-600" />
                    {f.fileName} {f.bucket ? `· ${f.bucket}` : ''}
                  </div>
                ))}
              </div>
            ))}
          </div>
        </div>
      )}
    </section>
  )
}

// ═══════════════════════ Paste ════════════════════════════════════════════

function PastePanel() {
  const f = useFusionPost()
  const qc = useQueryClient()
  const [content, setContent] = useState('')
  const [title, setTitle] = useState('')
  const [language, setLanguage] = useState('text')
  const list = useQuery({
    queryKey: ['pastes'],
    queryFn: async () => {
      const r = (await f.tools({ feature: 'paste', op: 'list' })) as { pastes: Array<{ id: string; title: string; language: string; bytes: number; createdAt: string; views: number }> }
      return r.pastes
    },
  })
  const create = useMutation({
    mutationFn: () => f.tools({ feature: 'paste', op: 'create', title, language, content }),
    onSuccess: () => {
      setContent('')
      setTitle('')
      void qc.invalidateQueries({ queryKey: ['pastes'] })
    },
  })
  const remove = useMutation({
    mutationFn: (id: string) => f.tools({ feature: 'paste', op: 'delete', id }),
    onSuccess: () => void qc.invalidateQueries({ queryKey: ['pastes'] }),
  })

  return (
    <div className="space-y-4">
      <section className="panel">
        <PanelHeader title="Paste — new snippet" meta={<span>64 KB cap · syntax highlighted by language tag</span>} />
        <div className="space-y-3 p-4">
          <div className="grid gap-2 sm:grid-cols-[1fr_160px]">
            <Input value={title} onChange={(e) => setTitle(e.target.value)} placeholder="Title" />
            <select value={language} onChange={(e) => setLanguage(e.target.value)} className="h-9 rounded border border-zinc-800 bg-zinc-950 px-2 text-[13px] text-zinc-300">
              {['text', 'markdown', 'json', 'javascript', 'typescript', 'python', 'sql', 'shell', 'yaml', 'html', 'css', 'go', 'rust'].map((l) => (
                <option key={l} value={l}>
                  {l}
                </option>
              ))}
            </select>
          </div>
          <Textarea value={content} onChange={(e) => setContent(e.target.value)} rows={6} placeholder="Paste text or code…" className="font-mono text-[12px]" />
          <Button size="sm" onClick={() => create.mutate()} disabled={!content.trim() || create.isPending} className="gap-1">
            <Plus className="size-3.5" /> Save snippet
          </Button>
        </div>
      </section>
      <section className="panel">
        <PanelHeader title="Snippets" meta={<span>{list.data?.length ?? 0} saved</span>} />
        {(list.data ?? []).length === 0 ? (
          <EmptyState icon={<Copy className="size-5" />} title="No snippets yet" hint="Save text or code above — share links come from the Share tab." />
        ) : (
          <table className="w-full">
            <tbody className="data-cell">
              {(list.data ?? []).map((p) => (
                <tr key={p.id} className="border-b border-zinc-800/60">
                  <Td className="py-2">
                    <span className="font-medium text-zinc-200">{p.title}</span>
                    <span className="ml-2 font-mono text-[10px] text-zinc-600">{p.language}</span>
                    <div className="text-[11px] text-zinc-600">
                      {formatBytes(p.bytes)} · {timeAgo(p.createdAt)} · {p.views} views
                    </div>
                  </Td>
                  <Td className="text-right">
                    <Button variant="ghost" size="sm" className="h-7 w-7 p-0 text-red-400" onClick={() => remove.mutate(p.id)}>
                      <Trash2 className="size-3.5" />
                    </Button>
                  </Td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </section>
    </div>
  )
}

// ═══════════════════════ Vault ════════════════════════════════════════════

function VaultPanel() {
  const f = useFusionPost()
  const qc = useQueryClient()
  const [name, setName] = useState('')
  const [value, setValue] = useState('')
  const [group, setGroup] = useState('default')
  const [reveal, setReveal] = useState<{ name: string; value: string } | null>(null)
  const list = useQuery({
    queryKey: ['vault'],
    queryFn: async () => {
      const r = (await f.security({ feature: 'vault', op: 'list' })) as { secrets: Array<{ id: string; name: string; group: string; masked: string; updatedAt: string; updatedBy: string }> }
      return r.secrets
    },
  })
  const create = useMutation({
    mutationFn: () => f.security({ feature: 'vault', op: 'create', name, value, group }),
    onSuccess: () => {
      setName('')
      setValue('')
      void qc.invalidateQueries({ queryKey: ['vault'] })
    },
  })
  const remove = useMutation({
    mutationFn: (n: string) => f.security({ feature: 'vault', op: 'delete', name: n }),
    onSuccess: () => void qc.invalidateQueries({ queryKey: ['vault'] }),
  })
  const read = useMutation({
    mutationFn: async (n: string) => (await f.security({ feature: 'vault', op: 'read', name: n })) as { value: string },
    onSuccess: (r, n) => setReveal({ name: n, value: r.value }),
  })

  return (
    <div className="space-y-4">
      <section className="panel">
        <PanelHeader title="Vault — new secret" meta={<span>AES-256-GCM at rest · values masked in lists</span>} />
        <div className="space-y-3 p-4">
          <div className="grid gap-2 sm:grid-cols-2">
            <div className="space-y-1">
              <Label className="text-[11px] uppercase tracking-wider text-zinc-500">Name</Label>
              <Input value={name} onChange={(e) => setName(e.target.value)} placeholder="API_SECRET" />
            </div>
            <div className="space-y-1">
              <Label className="text-[11px] uppercase tracking-wider text-zinc-500">Group</Label>
              <Input value={group} onChange={(e) => setGroup(e.target.value)} />
            </div>
          </div>
          <div className="space-y-1">
            <Label className="text-[11px] uppercase tracking-wider text-zinc-500">Value</Label>
            <Input value={value} onChange={(e) => setValue(e.target.value)} type="password" placeholder="secret value (encrypted before storage)" />
          </div>
          <Button size="sm" onClick={() => create.mutate()} disabled={!name.trim() || !value || create.isPending} className="gap-1">
            <Plus className="size-3.5" /> Seal secret
          </Button>
        </div>
      </section>
      <section className="panel">
        <PanelHeader title="Secrets" meta={<span>{list.data?.length ?? 0} stored</span>} />
        {(list.data ?? []).length === 0 ? (
          <EmptyState icon={<KeySquare className="size-5" />} title="Vault is empty" hint="Seal your first secret above — values are encrypted and never appear in lists or logs." />
        ) : (
          <table className="w-full">
            <tbody className="data-cell">
              {(list.data ?? []).map((s) => (
                <tr key={s.id} className="border-b border-zinc-800/60">
                  <Td className="py-2">
                    <span className="font-mono text-[13px] text-zinc-200">{s.name}</span>
                    <span className="ml-2 rounded border border-zinc-700 bg-zinc-800/60 px-1.5 py-0.5 font-mono text-[9px] uppercase text-zinc-500">{s.group}</span>
                    <div className="mt-0.5 font-mono text-[11px] text-zinc-600">{s.masked}</div>
                  </Td>
                  <Td className="text-right">
                    <div className="flex justify-end gap-1">
                      <Button variant="ghost" size="sm" className="h-7 w-7 p-0" title="Reveal once" onClick={() => read.mutate(s.name)}>
                        <Eye className="size-3.5" />
                      </Button>
                      <Button variant="ghost" size="sm" className="h-7 w-7 p-0 text-red-400" onClick={() => remove.mutate(s.name)}>
                        <Trash2 className="size-3.5" />
                      </Button>
                    </div>
                  </Td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
        {reveal && (
          <div className="border-t border-zinc-800 p-4">
            <div className="mb-1 font-mono text-[11px] text-zinc-500">{reveal.name} — revealed (authoritative copy is server-side only):</div>
            <code className="block break-all rounded border border-zinc-800 bg-zinc-950/60 p-2 font-mono text-[12px] text-emerald-300">{reveal.value}</code>
          </div>
        )}
      </section>
    </div>
  )
}

// ═══════════════════════ Snapshot ═════════════════════════════════════════

function SnapshotPanel() {
  const f = useFusionPost()
  const qc = useQueryClient()
  const [collection, setCollection] = useState('default')
  const snapshots = useQuery({
    queryKey: ['snapshots'],
    queryFn: async () => {
      const r = (await f.storage({ feature: 'snapshot', op: 'list' })) as { snapshots: Array<{ id: string; collection: string; keyCount: number; bytes: number; createdAt: string; contentSha: string; note: string | null }> }
      return r.snapshots
    },
  })
  const create = useMutation({
    mutationFn: () => f.storage({ feature: 'snapshot', op: 'create', collection }),
    onSuccess: () => void qc.invalidateQueries({ queryKey: ['snapshots'] }),
  })
  const restore = useMutation({
    mutationFn: (id: string) => f.storage({ feature: 'snapshot', op: 'restore', id }),
    onSuccess: () => void qc.invalidateQueries({ queryKey: ['snapshots'] }),
  })
  const remove = useMutation({
    mutationFn: (id: string) => f.storage({ feature: 'snapshot', op: 'delete', id }),
    onSuccess: () => void qc.invalidateQueries({ queryKey: ['snapshots'] }),
  })

  return (
    <div className="space-y-4">
      <section className="panel">
        <PanelHeader title="Snapshot — collection snapshots" meta={<span>restorable point-in-time copies</span>} />
        <div className="flex gap-2 p-4">
          <Input value={collection} onChange={(e) => setCollection(e.target.value)} placeholder="Collection name" className="flex-1" />
          <Button size="sm" onClick={() => create.mutate()} disabled={create.isPending} className="gap-1">
            <History className="size-3.5" /> Create
          </Button>
        </div>
      </section>
      <section className="panel">
        <PanelHeader title="Snapshots" meta={<span>{snapshots.data?.length ?? 0} stored</span>} />
        {(snapshots.data ?? []).length === 0 ? (
          <EmptyState icon={<History className="size-5" />} title="No snapshots yet" hint="Create one to capture a restorable state of a collection." />
        ) : (
          <table className="w-full">
            <thead>
              <tr>
                <Th>Collection</Th>
                <Th>Keys</Th>
                <Th>Size</Th>
                <Th>Created</Th>
                <Th>Actions</Th>
              </tr>
            </thead>
            <tbody className="data-cell">
              {(snapshots.data ?? []).map((s) => (
                <tr key={s.id} className="border-b border-zinc-800/60">
                  <Td>{s.collection}</Td>
                  <Td>{s.keyCount}</Td>
                  <Td>{formatBytes(s.bytes)}</Td>
                  <Td className="text-zinc-600">{timeAgo(s.createdAt)}</Td>
                  <Td>
                    <div className="flex gap-1">
                      <Button variant="ghost" size="sm" className="h-7 w-7 p-0" title="Restore" onClick={() => restore.mutate(s.id)}>
                        <RefreshCw className="size-3.5" />
                      </Button>
                      <Button variant="ghost" size="sm" className="h-7 w-7 p-0 text-red-400" onClick={() => remove.mutate(s.id)}>
                        <Trash2 className="size-3.5" />
                      </Button>
                    </div>
                  </Td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </section>
    </div>
  )
}

// ═══════════════════════ Recycle ═══════════════════════════════════════════

function RecyclePanel() {
  const f = useFusionPost()
  const qc = useQueryClient()
  const items = useQuery({
    queryKey: ['recycle'],
    queryFn: async () => {
      const r = (await f.storage({ feature: 'recycle', op: 'list' })) as { items: Array<{ id: string; kind: string; ref: string; fileName: string | null; size: number; deletedAt: string; expiresAt: string }> }
      return r.items
    },
    refetchInterval: 15_000,
  })
  const restore = useMutation({
    mutationFn: (id: string) => f.storage({ feature: 'recycle', op: 'restore', id }),
    onSuccess: () => void qc.invalidateQueries({ queryKey: ['recycle'] }),
  })
  const purge = useMutation({
    mutationFn: (id: string) => f.storage({ feature: 'recycle', op: 'purge', id }),
    onSuccess: () => void qc.invalidateQueries({ queryKey: ['recycle'] }),
  })

  return (
    <section className="panel">
      <PanelHeader title="Recycle — recoverable deletion" meta={<span>30-day retention (configurable)</span>} />
      {(items.data ?? []).length === 0 ? (
        <EmptyState icon={<Recycle className="size-5" />} title="Recycle bin is empty" hint="Deleted files and keys rest here before permanent removal." />
      ) : (
        <table className="w-full">
          <thead>
            <tr>
              <Th>Item</Th>
              <Th>Kind</Th>
              <Th>Size</Th>
              <Th>Deleted</Th>
              <Th>Expires</Th>
              <Th>Actions</Th>
            </tr>
          </thead>
          <tbody className="data-cell">
            {(items.data ?? []).map((i) => (
              <tr key={i.id} className="border-b border-zinc-800/60">
                <Td className="py-2">{i.fileName ?? i.ref}</Td>
                <Td>
                  <span className="rounded border border-zinc-700 bg-zinc-800/60 px-1.5 py-0.5 font-mono text-[9px] uppercase text-zinc-500">{i.kind}</span>
                </Td>
                <Td>{formatBytes(i.size)}</Td>
                <Td className="text-zinc-600">{timeAgo(i.deletedAt)}</Td>
                <Td className="text-zinc-600">{new Date(i.expiresAt).toLocaleDateString()}</Td>
                <Td>
                  <div className="flex gap-1">
                    <Button variant="ghost" size="sm" className="h-7 w-7 p-0" title="Restore" onClick={() => restore.mutate(i.id)}>
                      <RefreshCw className="size-3.5" />
                    </Button>
                    <Button variant="ghost" size="sm" className="h-7 w-7 p-0 text-red-400" title="Delete permanently" onClick={() => purge.mutate(i.id)}>
                      <Trash2 className="size-3.5" />
                    </Button>
                  </div>
                </Td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </section>
  )
}

// ═══════════════════════ Share links ═══════════════════════════════════════

function SharePanel() {
  const f = useFusionPost()
  const qc = useQueryClient()
  const links = useQuery({
    queryKey: ['share-links'],
    queryFn: async () => {
      const r = (await f.storage({ feature: 'share', op: 'list' })) as { links: Array<{ id: string; token: string; target: { kind: string; id: string }; mode: string; hasPassword: boolean; expiresAt: string | null; maxDownloads: number | null; downloads: number; createdAt: string; revoked: boolean }> }
      return r.links
    },
  })
  const revoke = useMutation({
    mutationFn: (id: string) => f.storage({ feature: 'share', op: 'revoke', id }),
    onSuccess: () => void qc.invalidateQueries({ queryKey: ['share-links'] }),
  })

  return (
    <section className="panel">
      <PanelHeader title="Share — controlled share links" meta={<span>password · expiry · download caps · QR in the file panel</span>} />
      {(links.data ?? []).length === 0 ? (
        <EmptyState icon={<Shield className="size-5" />} title="No share links yet" hint="Create links from any file (Files → actions → Share) with password, expiry and download limits." />
      ) : (
        <table className="w-full">
          <thead>
            <tr>
              <Th>Target</Th>
              <Th>Mode</Th>
              <Th>Downloads</Th>
              <Th>Expires</Th>
              <Th>Link</Th>
              <Th>Actions</Th>
            </tr>
          </thead>
          <tbody className="data-cell">
            {(links.data ?? []).map((l) => {
              const origin = typeof window !== 'undefined' ? window.location.origin : ''
              const url = `${origin}/share/f/${l.token}`
              return (
                <tr key={l.id} className={cn('border-b border-zinc-800/60', l.revoked && 'opacity-50')}>
                  <Td className="py-2">
                    <span className="rounded border border-zinc-700 bg-zinc-800/60 px-1.5 py-0.5 font-mono text-[9px] uppercase text-zinc-500">{l.target.kind}</span>{' '}
                    <span className="font-mono text-[12px] text-zinc-300">{l.target.id}</span>
                  </Td>
                  <Td>
                    {l.mode}
                    {l.hasPassword ? ' · pw' : ''}
                  </Td>
                  <Td>
                    {l.downloads}
                    {l.maxDownloads ? `/${l.maxDownloads}` : ''}
                  </Td>
                  <Td className="text-zinc-600">{l.expiresAt ? new Date(l.expiresAt).toLocaleDateString() : 'never'}</Td>
                  <Td>
                    <div className="flex items-center gap-1">
                      <code className="max-w-[160px] truncate font-mono text-[10px] text-emerald-400">{l.revoked ? '— revoked —' : url}</code>
                      {!l.revoked && (
                        <button
                          onClick={() => void navigator.clipboard.writeText(url)}
                          className="text-zinc-600 hover:text-zinc-300"
                          aria-label="Copy link"
                        >
                          <Copy className="size-3" />
                        </button>
                      )}
                    </div>
                  </Td>
                  <Td>
                    {!l.revoked && (
                      <Button variant="ghost" size="sm" className="h-7 w-7 p-0 text-red-400" title="Revoke" onClick={() => revoke.mutate(l.id)}>
                        <Trash2 className="size-3.5" />
                      </Button>
                    )}
                  </Td>
                </tr>
              )
            })}
          </tbody>
        </table>
      )}
    </section>
  )
}

// ═══════════════════════ Compress ══════════════════════════════════════════

function CompressPanel() {
  const f = useFusionPost()
  const qc = useQueryClient()
  const [fileIds, setFileIds] = useState('')
  const [result, setResult] = useState<string>('')
  const create = useMutation({
    mutationFn: async () => (await f.tools({
      feature: 'compress',
      op: 'create',
      fileIds: fileIds.split(/[,\s]+/).filter(Boolean),
    })) as { archive: { fileId: string; entries: number; bytes: number } },
    onSuccess: (r) => {
      setResult(`Archive created: ${r.archive.entries} files, ${formatBytes(r.archive.bytes)} (file id ${r.archive.fileId}).`)
      void qc.invalidateQueries()
    },
  })

  return (
    <section className="panel">
      <PanelHeader title="Compress — ZIP archives" meta={<span>pure-TS deflate · path-traversal guarded extraction</span>} />
      <div className="space-y-3 p-4">
        <div className="flex gap-2">
          <Input value={fileIds} onChange={(e) => setFileIds(e.target.value)} placeholder="File ids (comma-separated, from the Files view)" className="flex-1" />
          <Button size="sm" onClick={() => create.mutate()} disabled={!fileIds.trim() || create.isPending} className="gap-1">
            <Package className="size-3.5" /> Zip
          </Button>
        </div>
        {result && <p className="text-[12px] text-emerald-400">{result}</p>}
        <p className="text-[11px] leading-relaxed text-zinc-600">
          Archives become normal stored files; extract them from the Files view actions. Extraction validates every entry path (no absolute/traversal), caps entries + total bytes and refuses archive bombs.
        </p>
      </div>
    </section>
  )
}

// ═══════════════════════ Inspector ═════════════════════════════════════════

function InspectorPanel() {
  const f = useFusionPost()
  const [fileId, setFileId] = useState('')
  const [report, setReport] = useState<{
    file: { fileName: string; mimeType: string; size: number }
    encoding: string
    truncated: boolean
    text: string
    validation: { format: string; valid: boolean; message: string; stats?: Record<string, string | number> }
  } | null>(null)
  const [busy, setBusy] = useState(false)

  async function inspect() {
    if (!fileId.trim()) return
    setBusy(true)
    try {
      setReport(await f.tools({ feature: 'inspector', op: 'inspect', fileId }) as typeof report)
    } finally {
      setBusy(false)
    }
  }

  return (
    <section className="panel">
      <PanelHeader title="Inspector — file inspection" meta={<span>JSON · CSV · XML · YAML validation, capped reads</span>} />
      <div className="space-y-3 p-4">
        <div className="flex gap-2">
          <Input value={fileId} onChange={(e) => setFileId(e.target.value)} placeholder="Stored file id (from the Files view)" className="flex-1" />
          <Button size="sm" onClick={() => void inspect()} disabled={busy || !fileId.trim()} className="gap-1">
            {busy ? <Loader2 className="size-3.5 animate-spin" /> : <Eye className="size-3.5" />} Inspect
          </Button>
        </div>
        {report && (
          <div className="space-y-2">
            <div className="flex flex-wrap gap-2 text-[11px] text-zinc-500">
              <span className="text-zinc-300">{report.file.fileName}</span>
              <span>{report.file.mimeType}</span>
              <span>{formatBytes(report.file.size)}</span>
              <span className={report.validation.valid ? 'text-emerald-400' : 'text-red-400'}>
                {report.validation.format}: {report.validation.message}
              </span>
              {report.truncated && <span className="text-amber-500">truncated read</span>}
            </div>
            <pre className="max-h-72 overflow-auto rounded border border-zinc-800 bg-zinc-950/60 p-2 font-mono text-[11px] leading-relaxed text-zinc-400">
              {report.text.slice(0, 8000)}
            </pre>
          </div>
        )}
      </div>
    </section>
  )
}
