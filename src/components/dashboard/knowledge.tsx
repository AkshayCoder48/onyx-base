'use client'

/**
 * Recall — the Knowledge navigation tab.
 *
 * Three primary areas per the PRD (beginner-first):
 *   Spaces list → Space detail with: Documents / Search / Connect AI.
 * Advanced settings (chunk size, overlap, mode, retrieval limit) live behind
 * an "Advanced settings" disclosure with plain-language explanations.
 */

import { useState } from 'react'
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query'
import {
  Brain, Plus, Search, FileText, Trash2, RefreshCw, Link2, ClipboardPaste,
  ChevronDown, ChevronRight, Copy, Check, Loader2, KeyRound,
} from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Switch } from '@/components/ui/switch'
import { Textarea } from '@/components/ui/textarea'
import { cn } from '@/lib/utils'
import { PanelHeader, Th, Td, EmptyState, StatusDot } from './shared'
import { useApi } from '@/lib/api'

interface Space {
  id: string
  name: string
  description: string
  searchMode: 'keyword' | 'hybrid'
  chunkSize: number
  chunkOverlap: number
  retrievalLimit: number
  createdAt: string
  updatedAt: string
  docCount: number
  chunkCount: number
}

interface Doc {
  id: string
  spaceId: string
  filename: string
  status: 'pending' | 'indexed' | 'partial' | 'failed' | 'unsupported'
  statusNote: string | null
  pages: number | null
  chunkCount: number
  bytes: number
  source: string
  createdAt: string
  error: string | null
}

interface Stats {
  spaces: number
  documents: number
  indexed: number
  pending: number
  failed: number
  partial: number
  chunks: number
  searchModes: string[]
  lastActivity: string | null
}

export function KnowledgeView() {
  const call = useApi()
  const qc = useQueryClient()
  const overview = useQuery({
    queryKey: ['recall-overview'],
    queryFn: () => call<{ spaces: Space[]; stats: Stats; documents: Doc[] }>('/api/fusion/recall'),
  })
  const [selected, setSelected] = useState<string | null>(null)
  const spaces = overview.data?.spaces ?? []
  const space = spaces.find((s) => s.id === selected) ?? null

  if (!space) {
    return <SpacesList overview={overview} onSelect={(id) => setSelected(id)} />
  }
  return (
    <SpaceDetail
      space={space}
      docs={(overview.data?.documents ?? []).filter((d) => d.spaceId === space.id)}
      onBack={() => {
        setSelected(null)
        void qc.invalidateQueries({ queryKey: ['recall-overview'] })
      }}
    />
  )
}

// ═══════════════════════ Spaces list ═══════════════════════════════════════

function SpacesList({
  overview,
  onSelect,
}: {
  overview: ReturnType<typeof useQuery<{ spaces: Space[]; stats: Stats; documents: Doc[] }>>
  onSelect: (id: string) => void
}) {
  const call = useApi()
  const qc = useQueryClient()
  const [name, setName] = useState('')
  const [description, setDescription] = useState('')
  const [advanced, setAdvanced] = useState(false)
  const [hybrid, setHybrid] = useState(false)
  const [chunkSize, setChunkSize] = useState('1200')
  const [overlap, setOverlap] = useState('150')
  const stats = overview.data?.stats
  const spaces = overview.data?.spaces ?? []

  const create = useMutation({
    mutationFn: () =>
      call('/api/fusion/recall', {
        method: 'POST',
        body: JSON.stringify({
          action: 'space',
          name,
          description,
          searchMode: hybrid ? 'hybrid' : 'keyword',
          chunkSize: Number(chunkSize) || 1200,
          chunkOverlap: Number(overlap) || 150,
        }),
      }),
    onSuccess: () => {
      setName('')
      setDescription('')
      void qc.invalidateQueries({ queryKey: ['recall-overview'] })
    },
  })

  return (
    <div className="mx-auto w-full max-w-[1200px] space-y-4 px-4 py-6 sm:px-6">
      <header>
        <h1 className="text-lg font-semibold text-zinc-100">Recall — AI knowledge</h1>
        <p className="mt-0.5 text-xs text-zinc-500">
          Store documents that AI applications can search. Create a knowledge base, add documents, then connect your own AI agents through the retrieval API.
        </p>
      </header>

      {stats && (
        <section className="panel">
          <PanelHeader title="Knowledge overview" />
          <div className="grid grid-cols-2 gap-px bg-zinc-800/60 sm:grid-cols-3 lg:grid-cols-6">
            <KStat label="Spaces" value={stats.spaces} />
            <KStat label="Documents" value={stats.documents} />
            <KStat label="Indexed" value={stats.indexed} />
            <KStat label="Pending" value={stats.pending} />
            <KStat label="Failed" value={stats.failed} />
            <KStat label="Chunks" value={stats.chunks} />
          </div>
        </section>
      )}

      <section className="panel">
        <PanelHeader title="Create a knowledge base" meta={<span>name · documents · create — advanced settings optional</span>} />
        <div className="space-y-3 p-4">
          <div className="grid gap-3 sm:grid-cols-2">
            <div className="space-y-1.5">
              <Label className="text-[11px] uppercase tracking-wider text-zinc-500">Name</Label>
              <Input value={name} onChange={(e) => setName(e.target.value)} placeholder="e.g. Company Knowledge" />
            </div>
            <div className="space-y-1.5">
              <Label className="text-[11px] uppercase tracking-wider text-zinc-500">Description (optional)</Label>
              <Input value={description} onChange={(e) => setDescription(e.target.value)} placeholder="What lives in this space?" />
            </div>
          </div>
          <button
            onClick={() => setAdvanced((v) => !v)}
            className="flex items-center gap-1 text-[11px] uppercase tracking-wider text-zinc-500 transition-colors hover:text-zinc-300"
          >
            {advanced ? <ChevronDown className="size-3" /> : <ChevronRight className="size-3" />} Advanced settings
          </button>
          {advanced && (
            <div className="grid gap-3 rounded border border-zinc-800 bg-zinc-950/40 p-3 sm:grid-cols-2 lg:grid-cols-4">
              <div className="space-y-1.5">
                <Label className="text-[11px] uppercase tracking-wider text-zinc-500">Chunk size</Label>
                <Input value={chunkSize} onChange={(e) => setChunkSize(e.target.value)} inputMode="numeric" />
                <p className="text-[10px] leading-snug text-zinc-600">Splits documents into smaller pieces so an AI can find relevant information.</p>
              </div>
              <div className="space-y-1.5">
                <Label className="text-[11px] uppercase tracking-wider text-zinc-500">Chunk overlap</Label>
                <Input value={overlap} onChange={(e) => setOverlap(e.target.value)} inputMode="numeric" />
                <p className="text-[10px] leading-snug text-zinc-600">Characters shared between neighboring chunks so nothing gets cut mid-sentence.</p>
              </div>
              <div className="space-y-1.5">
                <Label className="text-[11px] uppercase tracking-wider text-zinc-500">Hybrid search</Label>
                <Switch checked={hybrid} onCheckedChange={setHybrid} />
                <p className="text-[10px] leading-snug text-zinc-600">Combines keyword search with meaning-based search (a local hashing embedding — no paid API).</p>
              </div>
            </div>
          )}
          <Button size="sm" onClick={() => create.mutate()} disabled={!name.trim() || create.isPending} className="gap-1">
            {create.isPending ? <Loader2 className="size-3.5 animate-spin" /> : <Plus className="size-3.5" />} Create knowledge base
          </Button>
        </div>
      </section>

      <section className="panel">
        <PanelHeader title="Your knowledge bases" meta={<span>{overview.data?.spaces.length ?? 0} spaces</span>} />
        {overview.isLoading && <div className="p-6 text-center text-xs text-zinc-500">Loading…</div>}
        {!overview.isLoading && spaces.length === 0 ? (
          <EmptyState
            icon={<Brain className="size-5" />}
            title="No knowledge bases yet"
            hint="Create one to make your documents searchable by AI applications."
          />
        ) : (
          <table className="w-full">
            <thead>
              <tr>
                <Th>Space</Th>
                <Th>Documents</Th>
                <Th>Chunks</Th>
                <Th>Search mode</Th>
                <Th>Updated</Th>
              </tr>
            </thead>
            <tbody className="data-cell">
              {spaces.map((s) => (
                <tr key={s.id} className="cursor-pointer border-b border-zinc-800/60 hover:bg-zinc-900/40" onClick={() => onSelect(s.id)}>
                  <Td className="py-2">
                    <div className="font-medium text-zinc-200">{s.name}</div>
                    {s.description && <div className="text-[11px] text-zinc-600">{s.description}</div>}
                  </Td>
                  <Td>{s.docCount}</Td>
                  <Td>{s.chunkCount}</Td>
                  <Td>
                    <span className="font-mono text-[11px] text-zinc-400">{s.searchMode}</span>
                  </Td>
                  <Td className="text-zinc-500">{new Date(s.updatedAt).toLocaleString()}</Td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </section>
    </div>
  )
}

function KStat({ label, value }: { label: string; value: string | number }) {
  return (
    <div className="bg-[#101013] px-4 py-3">
      <div className="text-[11px] uppercase tracking-wider text-zinc-500">{label}</div>
      <div className="mt-0.5 font-mono text-lg text-zinc-100">{value}</div>
    </div>
  )
}

// ═══════════════════════ Space detail ═════════════════════════════════════

function SpaceDetail({ space, docs, onBack }: { space: Space; docs: Doc[]; onBack: () => void }) {
  const [tab, setTab] = useState<'documents' | 'search' | 'connect'>('documents')
  return (
    <div className="mx-auto w-full max-w-[1200px] space-y-4 px-4 py-6 sm:px-6">
      <header className="flex flex-wrap items-center gap-3">
        <Button variant="ghost" size="sm" onClick={onBack}>
          ← All spaces
        </Button>
        <div>
          <h1 className="text-lg font-semibold text-zinc-100">{space.name}</h1>
          <p className="text-xs text-zinc-500">
            {space.docCount} documents · {space.chunkCount} chunks · {space.searchMode} search
          </p>
        </div>
      </header>
      <nav className="flex gap-1 border-b border-zinc-800 pb-px">
        {(
          [
            ['documents', 'Documents', FileText],
            ['search', 'Search', Search],
            ['connect', 'Connect AI', KeyRound],
          ] as const
        ).map(([key, label, Icon]) => (
          <button
            key={key}
            onClick={() => setTab(key)}
            className={cn(
              'flex items-center gap-1.5 border-b-2 px-3 py-2 text-[13px] font-medium transition-colors',
              tab === key ? 'border-emerald-400 text-emerald-300' : 'border-transparent text-zinc-500 hover:text-zinc-300',
            )}
          >
            <Icon className="size-3.5" />
            {label}
          </button>
        ))}
      </nav>
      {tab === 'documents' && <DocumentsTab space={space} docs={docs} />}
      {tab === 'search' && <SearchTab space={space} />}
      {tab === 'connect' && <ConnectTab space={space} />}
    </div>
  )
}

function DocumentsTab({ space, docs }: { space: Space; docs: Doc[] }) {
  const call = useApi()
  const qc = useQueryClient()
  const [pasteText, setPasteText] = useState('')
  const [pasteName, setPasteName] = useState('')
  const [url, setUrl] = useState('')

  const addPaste = useMutation({
    mutationFn: () =>
      call('/api/fusion/recall', {
        method: 'POST',
        body: JSON.stringify({ action: 'ingest', spaceId: space.id, source: 'text', text: pasteText, filename: pasteName || 'pasted.txt' }),
      }),
    onSuccess: () => {
      setPasteText('')
      setPasteName('')
      void qc.invalidateQueries({ queryKey: ['recall-overview'] })
    },
  })
  const addUrl = useMutation({
    mutationFn: () =>
      call('/api/fusion/recall', {
        method: 'POST',
        body: JSON.stringify({ action: 'ingest', spaceId: space.id, source: 'url', url }),
      }),
    onSuccess: () => setUrl(''),
  })
  const removeDoc = useMutation({
    mutationFn: (id: string) =>
      call('/api/fusion/recall', { method: 'POST', body: JSON.stringify({ action: 'doc-delete', id }) }),
    onSuccess: () => void qc.invalidateQueries({ queryKey: ['recall-overview'] }),
  })
  const reindexDoc = useMutation({
    mutationFn: (id: string) =>
      call('/api/fusion/recall', { method: 'POST', body: JSON.stringify({ action: 'reindex', id }) }),
    onSuccess: () => void qc.invalidateQueries({ queryKey: ['recall-overview'] }),
  })

  return (
    <div className="space-y-4">
      <section className="panel">
        <PanelHeader title="Add documents" meta={<span>paste text · import URL · ingest a stored file</span>} />
        <div className="space-y-4 p-4">
          <div className="grid gap-3 sm:grid-cols-[220px_1fr_auto]">
            <Input value={pasteName} onChange={(e) => setPasteName(e.target.value)} placeholder="filename (optional)" />
            <Textarea value={pasteText} onChange={(e) => setPasteText(e.target.value)} rows={3} placeholder="Paste document text… (md, code, notes)" />
            <Button size="sm" variant="outline" className="gap-1" disabled={!pasteText.trim() || addPaste.isPending} onClick={() => addPaste.mutate()}>
              <ClipboardPaste className="size-3.5" /> Add
            </Button>
          </div>
          <div className="grid gap-3 sm:grid-cols-[1fr_auto]">
            <Input value={url} onChange={(e) => setUrl(e.target.value)} placeholder="https://example.com/article (SSRF-guarded URL import)" />
            <Button size="sm" variant="outline" className="gap-1" disabled={!url.trim() || addUrl.isPending} onClick={() => addUrl.mutate()}>
              <Link2 className="size-3.5" /> Import
            </Button>
          </div>
          <p className="text-[11px] leading-relaxed text-zinc-600">
            PDFs, DOCX, Markdown, CSV, JSON, XML, code files — uploaded via the Storage → Files panel can be ingested by file id without a duplicate copy. Scanned (image-only) PDFs cannot be text-extracted here — OCR is not bundled in this deployment.
          </p>
        </div>
      </section>

      <section className="panel">
        <PanelHeader title="Documents" meta={<span>{docs.length} in this space</span>} />
        {docs.length === 0 ? (
          <EmptyState icon={<FileText className="size-5" />} title="No documents yet" hint="Paste text or import a URL above — indexing runs immediately." />
        ) : (
          <table className="w-full">
            <thead>
              <tr>
                <Th>Document</Th>
                <Th>Status</Th>
                <Th>Chunks</Th>
                <Th>Size</Th>
                <Th>Added</Th>
                <Th>Actions</Th>
              </tr>
            </thead>
            <tbody className="data-cell">
              {docs.map((d) => (
                <tr key={d.id} className="border-b border-zinc-800/60">
                  <Td className="py-2">
                    <div className="font-medium text-zinc-200">{d.filename}</div>
                    <div className="text-[10px] text-zinc-600">
                      via {d.source}
                      {d.error ? ` · ${d.error}` : ''}
                      {d.statusNote ? ` · ${d.statusNote}` : ''}
                    </div>
                  </Td>
                  <Td>
                    <span className="inline-flex items-center gap-1.5">
                      <StatusDot status={docStatus(d.status)} />
                      <span className="text-zinc-400">{d.status}</span>
                    </span>
                  </Td>
                  <Td>{d.chunkCount}</Td>
                  <Td>{(d.bytes / 1024).toFixed(1)} KB</Td>
                  <Td className="text-zinc-500">{new Date(d.createdAt).toLocaleDateString()}</Td>
                  <Td>
                    <div className="flex gap-1">
                      <Button variant="ghost" size="sm" className="h-7 w-7 p-0" title="Re-index" onClick={() => reindexDoc.mutate(d.id)}>
                        <RefreshCw className="size-3.5" />
                      </Button>
                      <Button variant="ghost" size="sm" className="h-7 w-7 p-0 text-red-400 hover:text-red-300" title="Delete" onClick={() => removeDoc.mutate(d.id)}>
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

function docStatus(s: Doc['status']): 'healthy' | 'degraded' | 'offline' {
  if (s === 'indexed') return 'healthy'
  if (s === 'pending' || s === 'partial') return 'degraded'
  return 'offline'
}

function SearchTab({ space }: { space: Space }) {
  const call = useApi()
  const [query, setQuery] = useState('')
  const [mode, setMode] = useState<'keyword' | 'hybrid'>('keyword')
  const [limit, setLimit] = useState('5')
  const [results, setResults] = useState<Array<{ filename: string; content: string; score: number; page: number | null; heading: string | null; chunkId: string }> | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')

  async function run() {
    if (!query.trim()) return
    setBusy(true)
    setError('')
    setResults(null)
    try {
      const r = await call<{ results: typeof results; mode: string }>('/api/fusion/recall', {
        method: 'POST',
        body: JSON.stringify({ action: 'search', spaceId: space.id, query, mode, limit: Number(limit) || 5 }),
      })
      setResults(r.results)
    } catch (err) {
      setError((err as Error).message)
    } finally {
      setBusy(false)
    }
  }

  return (
    <section className="panel">
      <PanelHeader title="Retrieval playground" meta={<span>test retrieval without connecting an external AI</span>} />
      <div className="space-y-3 p-4">
        <div className="grid gap-3 sm:grid-cols-[1fr_140px_100px_auto]">
          <Input value={query} onChange={(e) => setQuery(e.target.value)} onKeyDown={(e) => e.key === 'Enter' && void run()} placeholder="Ask anything — e.g. How does authentication work?" />
          <select value={mode} onChange={(e) => setMode(e.target.value as 'keyword' | 'hybrid')} className="h-9 rounded border border-zinc-800 bg-zinc-950 px-2 text-[13px] text-zinc-300">
            <option value="keyword">keyword</option>
            <option value="hybrid">hybrid</option>
          </select>
          <Input value={limit} onChange={(e) => setLimit(e.target.value)} inputMode="numeric" placeholder="limit" />
          <Button size="sm" onClick={() => void run()} disabled={busy || !query.trim()} className="gap-1">
            {busy ? <Loader2 className="size-3.5 animate-spin" /> : <Search className="size-3.5" />} Search
          </Button>
        </div>
        {error && <p className="text-[12px] text-red-400">{error}</p>}
        {results && results.length === 0 && <p className="text-[12px] text-zinc-500">No matching chunks for that query.</p>}
        {results && results.length > 0 && (
          <div className="space-y-2">
            {results.map((r, i) => (
              <div key={r.chunkId} className="rounded border border-zinc-800 bg-zinc-950/40 p-3">
                <div className="mb-1 flex flex-wrap items-center gap-2 text-[11px] text-zinc-500">
                  <span className="font-mono text-emerald-400">#{i + 1}</span>
                  <span className="text-zinc-400">{r.filename}</span>
                  {r.page ? <span>page {r.page}</span> : null}
                  {r.heading ? <span className="text-zinc-500">§ {r.heading}</span> : null}
                  <span className="ml-auto font-mono text-zinc-600">score {r.score}</span>
                </div>
                <p className="line-clamp-4 text-[12px] leading-relaxed text-zinc-400">{r.content}</p>
              </div>
            ))}
            <p className="text-[11px] text-zinc-600">
              Citations carry filename + page + heading exactly as retrieved — page numbers appear only when the source document had page information (never fabricated).
            </p>
          </div>
        )}
      </div>
    </section>
  )
}

function ConnectTab({ space }: { space: Space }) {
  const origin = typeof window !== 'undefined' ? window.location.origin : 'https://your-deployment.vercel.app'
  const searchCode = `curl -X POST ${origin}/api/recall/search \\
  -H "Authorization: Bearer YOUR_API_KEY" \\
  -H "Content-Type: application/json" \\
  -d '{"space_id":"${space.id}","query":"How does our auth work?","limit":5}'`
  const pyCode = `import requests

r = requests.post(
    "${origin}/api/recall/search",
    headers={"Authorization": "Bearer YOUR_API_KEY"},
    json={"space_id": "${space.id}", "query": "How does our auth work?", "limit": 5},
)
for hit in r.json()["results"]:
    print(hit["filename"], hit["page"], hit["score"])`
  return (
    <div className="space-y-4">
      <section className="panel">
        <PanelHeader title="Connect your AI application" meta={<span>retrieval API — the agent generates the answer; Recall supplies the knowledge</span>} />
        <div className="space-y-3 p-4 text-[13px] leading-relaxed text-zinc-400">
          <ol className="list-decimal space-y-1 pl-4">
            <li>Create a Share Token (Developer → Share Tokens) with read permission — or use your account API key.</li>
            <li>POST queries to the search endpoint below (Bearer key or X-Share-Token).</li>
            <li>Feed the returned chunks to your AI as context; cite filename + page.</li>
          </ol>
          <div className="rounded border border-zinc-800 bg-zinc-950/40 p-3 font-mono text-[12px] text-zinc-400">
            <div className="text-zinc-500">Space ID</div>
            <div className="mt-0.5 flex items-center gap-2">
              <span className="text-emerald-300">{space.id}</span>
              <CopyText text={space.id} />
            </div>
          </div>
        </div>
      </section>
      <section className="panel">
        <PanelHeader title="Examples" />
        <div className="grid gap-px bg-zinc-800/60 lg:grid-cols-2">
          <CodeBlock label="cURL" code={searchCode} />
          <CodeBlock label="Python" code={pyCode} />
        </div>
      </section>
      <p className="px-1 text-[11px] leading-relaxed text-zinc-600">
        The retrieval API response carries <code>document_id</code>, <code>filename</code>, <code>content</code>, <code>score</code>, <code>page</code> (when the source had pages), <code>heading</code> and <code>chunk_id</code> — everything an AI needs to cite sources. Space access is scoped to your account; share tokens never cross accounts.
      </p>
    </div>
  )
}

function CodeBlock({ label, code }: { label: string; code: string }) {
  return (
    <div className="bg-[#101013] p-3">
      <div className="mb-1.5 flex items-center justify-between">
        <span className="text-[11px] font-medium uppercase tracking-wider text-zinc-500">{label}</span>
        <CopyText text={code} />
      </div>
      <pre className="overflow-auto font-mono text-[11px] leading-relaxed text-zinc-400">{code}</pre>
    </div>
  )
}

function CopyText({ text }: { text: string }) {
  const [copied, setCopied] = useState(false)
  return (
    <button
      onClick={() => {
        void navigator.clipboard.writeText(text).then(() => {
          setCopied(true)
          setTimeout(() => setCopied(false), 1500)
        })
      }}
      className="text-zinc-600 transition-colors hover:text-zinc-300"
      aria-label="Copy"
    >
      {copied ? <Check className="size-3.5 text-emerald-400" /> : <Copy className="size-3.5" />}
    </button>
  )
}
