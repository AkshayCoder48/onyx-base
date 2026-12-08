'use client'

/**
 * AI & Intelligence — the single AI navigation tab.
 *
 * Internal tabs (the PRD's structure):
 *   Overview  — live gateway stats (models, providers, health, traffic)
 *   Playground — real chat against the fleet (streaming)
 *   Models    — the fleet catalog with capabilities + search/filter
 *   Providers — provider directory with honest upstream identity
 *   API Docs  — developer center: base URL, auth, examples, explorer
 *
 * Everything calls the REAL /api/ai/v1/* endpoints — no mocked numbers.
 */

import { useEffect, useMemo, useRef, useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import {
  Sparkles, Play, Boxes, Network, BookOpen, Send, Square, Copy, Check, Search,
  MessageSquare, Zap,
} from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Textarea } from '@/components/ui/textarea'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { Switch } from '@/components/ui/switch'
import { Label } from '@/components/ui/label'
import { cn } from '@/lib/utils'
import { PanelHeader, Th, Td, StatusDot, EmptyState } from './shared'
import { api } from '@/lib/api'

type Tab = 'overview' | 'playground' | 'models' | 'providers' | 'docs'

interface ModelEntry {
  id: string
  name: string
  provider: string
  family: string
  variant: string | null
  version: string | null
  category: string
  content_classification?: string
  uncensored?: boolean
  thinking?: boolean
  capabilities: string[]
  context_window: number | null
  aliases?: readonly string[]
  status?: string
}

interface StatusResponse {
  gateway: {
    total_models: number
    healthy_models: number
    providers: number
    overall_success_rate: number
    total_requests: number
    total_errors: number
    streaming_requests: number
    average_ttft_ms: number
    average_latency_ms: number
  }
  providers: Array<{
    id: string
    name: string
    models: number
    active_models: number
    status: string
    success_rate: number | null
    latency_ms: number | null
    message?: string | null
  }>
  models: Array<{
    id: string
    provider: string
    status: string
    failure_count: number
    latency_ms: number | null
    last_success: string | null
    last_failure: string | null
  }>
}

const TABS: Array<{ key: Tab; label: string; icon: typeof Sparkles }> = [
  { key: 'overview', label: 'Overview', icon: Sparkles },
  { key: 'playground', label: 'Playground', icon: Play },
  { key: 'models', label: 'Models', icon: Boxes },
  { key: 'providers', label: 'Providers', icon: Network },
  { key: 'docs', label: 'API & Docs', icon: BookOpen },
]

export function AiIntelligenceView() {
  const [tab, setTab] = useState<Tab>('overview')
  return (
    <div className="mx-auto w-full max-w-[1200px] px-4 py-6 sm:px-6">
      <header className="mb-4">
        <h1 className="text-lg font-semibold text-zinc-100">AI &amp; Intelligence</h1>
        <p className="mt-0.5 text-xs text-zinc-500">
          Free multi-provider AI gateway — OpenAI-compatible. One fleet of models across verified keyless providers, with streaming, tools and health-aware routing.
        </p>
      </header>
      <nav className="mb-4 flex flex-wrap gap-1 border-b border-zinc-800 pb-px">
        {TABS.map((t) => (
          <button
            key={t.key}
            onClick={() => setTab(t.key)}
            className={cn(
              'flex items-center gap-1.5 border-b-2 px-3 py-2 text-[13px] font-medium transition-colors',
              tab === t.key
                ? 'border-emerald-400 text-emerald-300'
                : 'border-transparent text-zinc-500 hover:text-zinc-300',
            )}
          >
            <t.icon className="size-3.5" />
            {t.label}
          </button>
        ))}
      </nav>
      {tab === 'overview' && <OverviewTab />}
      {tab === 'playground' && <PlaygroundTab />}
      {tab === 'models' && <ModelsTab />}
      {tab === 'providers' && <ProvidersTab />}
      {tab === 'docs' && <DocsTab />}
    </div>
  )
}

// ═══════════════════════ Overview ═════════════════════════════════════════

function OverviewTab() {
  const status = useQuery({
    queryKey: ['ai-status'],
    queryFn: () => api<StatusResponse>('/api/ai/v1/status'),
    refetchInterval: 30_000,
  })
  const models = useQuery({
    queryKey: ['ai-models'],
    queryFn: () => api<{ data: ModelEntry[] }>('/api/ai/v1/models'),
    staleTime: 5 * 60_000,
  })
  const fleet = models.data?.data ?? []
  const g = status.data?.gateway
  const toolCount = fleet.filter((m) => m.capabilities.includes('tools')).length
  const streamCount = fleet.filter((m) => m.capabilities.includes('streaming')).length

  return (
    <div className="space-y-4">
      <section className="panel">
        <PanelHeader title="Gateway" meta={<span>live — refreshed every 30s</span>} />
        <div className="grid grid-cols-2 gap-px bg-zinc-800/60 sm:grid-cols-3 lg:grid-cols-6">
          <Stat label="Fleet models" value={fleet.length} />
          <Stat label="Catalog models" value={g?.total_models ?? 0} />
          <Stat label="Providers" value={g?.providers ?? 0} />
          <Stat label="Tool-capable" value={toolCount} />
          <Stat label="Stream-capable" value={streamCount} />
          <Stat label="Success rate" value={g ? `${Math.round(g.overall_success_rate * 100)}%` : '—'} />
        </div>
        <div className="grid grid-cols-2 gap-px border-t border-zinc-800/60 bg-zinc-800/60 sm:grid-cols-4">
          <Stat label="Requests (window)" value={g?.total_requests ?? 0} />
          <Stat label="Errors (window)" value={g?.total_errors ?? 0} />
          <Stat label="Avg TTFT" value={g?.average_ttft_ms ? `${Math.round(g.average_ttft_ms)}ms` : '—'} />
          <Stat label="Avg latency" value={g?.average_latency_ms ? `${Math.round(g.average_latency_ms)}ms` : '—'} />
        </div>
      </section>
      <section className="panel">
        <PanelHeader title="Provider health" meta={<span>{status.data?.providers.length ?? 0} providers</span>} />
        <table className="w-full">
          <thead>
            <tr>
              <Th>Provider</Th>
              <Th>Status</Th>
              <Th>Models</Th>
              <Th>Success</Th>
              <Th>Latency</Th>
            </tr>
          </thead>
          <tbody className="data-cell">
            {(status.data?.providers ?? []).slice(0, 12).map((p) => (
              <tr key={p.id} className="border-b border-zinc-800/60">
                <Td className="font-medium text-zinc-200">{p.name}</Td>
                <Td>
                  <span className="inline-flex items-center gap-1.5">
                    <StatusDot status={mapStatus(p.status)} />
                    <span className="text-zinc-400">{p.status}</span>
                  </span>
                </Td>
                <Td>
                  {p.active_models}/{p.models}
                </Td>
                <Td>{p.success_rate !== null ? `${Math.round(p.success_rate * 100)}%` : '—'}</Td>
                <Td>{p.latency_ms !== null && p.latency_ms > 0 ? `${Math.round(p.latency_ms)}ms` : '—'}</Td>
              </tr>
            ))}
          </tbody>
        </table>
        {status.isLoading && <div className="p-6 text-center text-xs text-zinc-500">Loading gateway status…</div>}
      </section>
      <p className="px-1 text-[11px] leading-relaxed text-zinc-600">
        Stats come from this instance&apos;s in-memory gateway services (rolling window). Upstream providers are third-party free community services — never represented as Onyx infrastructure. Anonymous chat is available; bring your own OnyxBase key for usage tracking.
      </p>
    </div>
  )
}

function Stat({ label, value }: { label: string; value: string | number }) {
  return (
    <div className="bg-[#101013] px-4 py-3">
      <div className="text-[11px] uppercase tracking-wider text-zinc-500">{label}</div>
      <div className="mt-0.5 font-mono text-lg text-zinc-100">{value}</div>
    </div>
  )
}

function mapStatus(s: string): 'healthy' | 'degraded' | 'offline' | 'unhealthy' {
  if (s === 'active' || s === 'healthy') return 'healthy'
  if (s === 'degraded') return 'degraded'
  return 'offline'
}

// ═══════════════════════ Playground ════════════════════════════════════════

interface ChatMessage {
  role: 'user' | 'assistant'
  content: string
  ttftMs?: number
  totalMs?: number
  model?: string
}

function PlaygroundTab() {
  const models = useQuery({
    queryKey: ['ai-models'],
    queryFn: () => api<{ data: ModelEntry[] }>('/api/ai/v1/models'),
    staleTime: 5 * 60_000,
  })
  const fleet = models.data?.data ?? []
  const [model, setModel] = useState<string>('')
  const [system, setSystem] = useState('')
  const [streaming, setStreaming] = useState(true)
  const [input, setInput] = useState('')
  const [messages, setMessages] = useState<ChatMessage[]>([])
  const [busy, setBusy] = useState(false)
  const abortRef = useRef<AbortController | null>(null)
  const scrollRef = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (!model && fleet.length > 0) setModel(fleet[0]!.id)
  }, [fleet, model])
  useEffect(() => {
    scrollRef.current?.scrollTo({ top: scrollRef.current.scrollHeight })
  }, [messages])

  async function send() {
    const text = input.trim()
    if (!text || busy || !model) return
    setInput('')
    const history = [...messages, { role: 'user' as const, content: text }]
    setMessages([...history, { role: 'assistant' as const, content: '' }])
    setBusy(true)
    const ctrl = new AbortController()
    abortRef.current = ctrl
    const started = Date.now()
    let firstTokenAt = 0
    try {
      const payload: Record<string, unknown> = {
        model,
        stream: streaming,
        messages: [
          ...(system.trim() ? [{ role: 'system', content: system.trim() }] : []),
          ...history.map((m) => ({ role: m.role, content: m.content })),
        ],
      }
      const res = await fetch('/api/ai/v1/chat/completions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
        signal: ctrl.signal,
      })
      if (!res.ok) {
        const errText = await res.text().catch(() => '')
        let msg = `HTTP ${res.status}`
        try {
          const j = JSON.parse(errText) as { error?: { message?: string } }
          if (j.error?.message) msg = j.error.message
        } catch {
          /* raw */
        }
        setMessages((m) => [...m.slice(0, -1), { role: 'assistant', content: `⚠ ${msg}` }])
        return
      }
      if (streaming && res.body) {
        const reader = res.body.getReader()
        const decoder = new TextDecoder()
        let buf = ''
        let acc = ''
        for (;;) {
          const { done, value } = await reader.read()
          if (done) break
          buf += decoder.decode(value, { stream: true })
          const lines = buf.split('\n')
          buf = lines.pop() ?? ''
          for (const line of lines) {
            const t = line.trim()
            if (!t.startsWith('data:')) continue
            const data = t.slice(5).trim()
            if (data === '[DONE]') continue
            try {
              const j = JSON.parse(data) as { choices?: Array<{ delta?: { content?: string; reasoning_content?: string } }> }
              const delta = j.choices?.[0]?.delta?.content ?? ''
              if (delta) {
                if (!firstTokenAt) firstTokenAt = Date.now()
                acc += delta
                setMessages((m) => [...m.slice(0, -1), { role: 'assistant', content: acc, ttftMs: firstTokenAt - started }])
              }
            } catch {
              /* partial json line */
            }
          }
        }
        setMessages((m) => [...m.slice(0, -1), { role: 'assistant', content: acc, model, ttftMs: firstTokenAt ? firstTokenAt - started : undefined, totalMs: Date.now() - started }])
      } else {
        const j = (await res.json()) as { choices?: Array<{ message?: { content?: string } }> }
        const content = j.choices?.[0]?.message?.content ?? ''
        setMessages((m) => [...m.slice(0, -1), { role: 'assistant', content, model, totalMs: Date.now() - started }])
      }
    } catch (err) {
      if ((err as Error).name !== 'AbortError') {
        setMessages((m) => [...m.slice(0, -1), { role: 'assistant', content: `⚠ ${(err as Error).message}` }])
      }
    } finally {
      setBusy(false)
      abortRef.current = null
    }
  }

  function stop() {
    abortRef.current?.abort()
    setBusy(false)
  }

  return (
    <div className="grid gap-4 lg:grid-cols-[1fr_280px]">
      <section className="panel flex min-h-[420px] flex-col">
        <PanelHeader
          title="Chat playground"
          meta={<span className="font-mono">{model || '—'}</span>}
          actions={
            messages.length > 0 ? (
              <Button variant="ghost" size="sm" onClick={() => setMessages([])}>
                Clear
              </Button>
            ) : null
          }
        />
        <div ref={scrollRef} className="flex-1 overflow-y-auto p-4">
          {messages.length === 0 ? (
            <EmptyState
              icon={<MessageSquare className="size-5" />}
              title="Start a conversation"
              hint="Messages go through the same OpenAI-compatible gateway the API exposes — pick a model and send."
            />
          ) : (
            <div className="space-y-3">
              {messages.map((m, i) => (
                <div key={i} className={cn('flex', m.role === 'user' ? 'justify-end' : 'justify-start')}>
                  <div
                    className={cn(
                      'max-w-[85%] rounded-md border px-3 py-2 text-[13px] leading-relaxed whitespace-pre-wrap',
                      m.role === 'user'
                        ? 'border-emerald-400/20 bg-emerald-400/10 text-emerald-50'
                        : 'border-zinc-800 bg-zinc-900/60 text-zinc-300',
                    )}
                  >
                    {m.content || (busy && i === messages.length - 1 ? '…' : '')}
                    {m.role === 'assistant' && m.totalMs ? (
                      <div className="mt-1.5 border-t border-zinc-800/60 pt-1 font-mono text-[10px] text-zinc-600">
                        {m.ttftMs ? `ttft ${m.ttftMs}ms · ` : ''}total {m.totalMs}ms · {m.model}
                      </div>
                    ) : null}
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
        <div className="border-t border-zinc-800 p-3">
          <div className="flex items-end gap-2">
            <Textarea
              value={input}
              onChange={(e) => setInput(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !e.shiftKey) {
                  e.preventDefault()
                  void send()
                }
              }}
              placeholder="Send a message… (Enter to send, Shift+Enter for newline)"
              rows={2}
              className="min-h-[44px] flex-1"
            />
            {busy ? (
              <Button variant="destructive" size="sm" onClick={stop} className="h-9 gap-1">
                <Square className="size-3.5" /> Stop
              </Button>
            ) : (
              <Button size="sm" onClick={() => void send()} disabled={!input.trim() || !model} className="h-9 gap-1">
                <Send className="size-3.5" /> Send
              </Button>
            )}
          </div>
        </div>
      </section>
      <aside className="space-y-4">
        <section className="panel">
          <PanelHeader title="Request" />
          <div className="space-y-3 p-4">
            <div className="space-y-1.5">
              <Label className="text-[11px] uppercase tracking-wider text-zinc-500">Model</Label>
              <Select value={model} onValueChange={setModel}>
                <SelectTrigger className="h-8 w-full">
                  <SelectValue placeholder="Pick a fleet model" />
                </SelectTrigger>
                <SelectContent>
                  {fleet.map((m) => (
                    <SelectItem key={m.id} value={m.id}>
                      {m.name}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
            <div className="space-y-1.5">
              <Label className="text-[11px] uppercase tracking-wider text-zinc-500">System prompt</Label>
              <Textarea value={system} onChange={(e) => setSystem(e.target.value)} rows={3} placeholder="Optional system prompt" />
            </div>
            <div className="flex items-center justify-between">
              <Label className="text-[13px] text-zinc-300">Streaming</Label>
              <Switch checked={streaming} onCheckedChange={setStreaming} />
            </div>
          </div>
        </section>
        <p className="px-1 text-[11px] leading-relaxed text-zinc-600">
          The playground uses real fleet models through <code className="text-zinc-500">/api/ai/v1/chat/completions</code>. Diagnostics show time-to-first-token and total time only when actually measured.
        </p>
      </aside>
    </div>
  )
}

// ═══════════════════════ Models ════════════════════════════════════════════

const CATEGORY_FILTERS = ['all', 'professional', 'reasoning', 'coding', 'fast', 'long-context'] as const

function ModelsTab() {
  const models = useQuery({
    queryKey: ['ai-models'],
    queryFn: () => api<{ data: ModelEntry[] }>('/api/ai/v1/models'),
    staleTime: 5 * 60_000,
  })
  const [q, setQ] = useState('')
  const [cat, setCat] = useState<(typeof CATEGORY_FILTERS)[number]>('all')
  const fleet = models.data?.data ?? []
  const filtered = useMemo(() => {
    const needle = q.toLowerCase()
    return fleet.filter((m) => {
      if (needle && !`${m.id} ${m.name} ${m.family}`.toLowerCase().includes(needle)) return false
      if (cat !== 'all') {
        if (cat === 'reasoning' && !m.thinking && !m.name.toLowerCase().includes('reason')) return false
        if (cat === 'coding' && !m.capabilities.includes('tools')) return false
        if (cat === 'fast' && !m.name.toLowerCase().match(/flash|mini|fast|nano/)) return false
        if (cat === 'long-context' && (m.context_window ?? 0) < 256_000) return false
      }
      return true
    })
  }, [fleet, q, cat])

  return (
    <section className="panel">
      <PanelHeader
        title="Model fleet"
        meta={<span>{fleet.length} fleet models</span>}
        actions={
          <div className="flex items-center gap-2">
            <div className="relative">
              <Search className="absolute left-2 top-1/2 size-3.5 -translate-y-1/2 text-zinc-600" />
              <Input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search models…" className="h-8 w-44 pl-7 text-[13px]" />
            </div>
            <Select value={cat} onValueChange={(v) => setCat(v as (typeof CATEGORY_FILTERS)[number])}>
              <SelectTrigger className="h-8 w-36">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {CATEGORY_FILTERS.map((c) => (
                  <SelectItem key={c} value={c}>
                    {c}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
        }
      />
      <table className="w-full">
        <thead>
          <tr>
            <Th>Model</Th>
            <Th>Family</Th>
            <Th>Capabilities</Th>
            <Th>Context</Th>
            <Th>Copy</Th>
          </tr>
        </thead>
        <tbody className="data-cell">
          {filtered.map((m) => (
            <tr key={m.id} className="border-b border-zinc-800/60 hover:bg-zinc-900/40">
              <Td className="py-2">
                <div className="font-medium text-zinc-200">{m.name}</div>
                <div className="font-mono text-[10px] text-zinc-600">{m.id}</div>
              </Td>
              <Td className="text-zinc-400">
                {m.family}
                {m.version ? ` · ${m.version}` : ''}
                {m.uncensored ? <span className="ml-1 text-[10px] text-amber-500">18+</span> : null}
              </Td>
              <Td>
                <div className="flex flex-wrap gap-1">
                  {m.capabilities.map((c) => (
                    <span key={c} className="rounded border border-zinc-700 bg-zinc-800/60 px-1.5 py-0.5 font-mono text-[9px] uppercase text-zinc-400">
                      {c}
                    </span>
                  ))}
                </div>
              </Td>
              <Td className="text-zinc-400">{m.context_window ? `${Math.round(m.context_window / 1000)}k` : 'unknown'}</Td>
              <Td>
                <CopyButton text={m.id} />
              </Td>
            </tr>
          ))}
        </tbody>
      </table>
      {models.isLoading && <div className="p-6 text-center text-xs text-zinc-500">Loading fleet…</div>}
      {!models.isLoading && filtered.length === 0 && (
        <EmptyState icon={<Boxes className="size-5" />} title="No models match" hint="Try a different search or category filter." />
      )}
    </section>
  )
}

// ═══════════════════════ Providers ════════════════════════════════════════

function ProvidersTab() {
  const providers = useQuery({
    queryKey: ['ai-providers'],
    queryFn: () => api<{ data: Array<{ id: string; name: string; description: string | null; models: number; active_models: number; status: string; upstream_identity: string }> }>('/api/ai/v1/providers'),
    staleTime: 60_000,
  })
  const rows = providers.data?.data ?? []
  return (
    <section className="panel">
      <PanelHeader title="Providers" meta={<span>{rows.length} integrated upstreams</span>} />
      <table className="w-full">
        <thead>
          <tr>
            <Th>Provider</Th>
            <Th>Status</Th>
            <Th>Models</Th>
            <Th className="max-w-[380px]">Description</Th>
          </tr>
        </thead>
        <tbody className="data-cell">
          {rows.map((p) => (
            <tr key={p.id} className="border-b border-zinc-800/60">
              <Td className="py-2 font-medium text-zinc-200">{p.name}</Td>
              <Td>
                <span className="inline-flex items-center gap-1.5">
                  <StatusDot status={mapStatus(p.status)} />
                  <span className="text-zinc-400">{p.status}</span>
                </span>
              </Td>
              <Td>
                {p.active_models}/{p.models}
              </Td>
              <Td className="text-zinc-500">{p.description ?? '—'}</Td>
            </tr>
          ))}
        </tbody>
      </table>
      {providers.isLoading && <div className="p-6 text-center text-xs text-zinc-500">Loading providers…</div>}
      <p className="border-t border-zinc-800 px-4 py-2 text-[11px] leading-relaxed text-zinc-600">
        All upstream providers are third-party free services verified to work without signup, API keys or payment. They are credited above and never represented as Onyx-owned infrastructure.
      </p>
    </section>
  )
}

// ═══════════════════════ API docs ══════════════════════════════════════════

function DocsTab() {
  const origin = typeof window !== 'undefined' ? window.location.origin : 'https://your-deployment.vercel.app'
  const [explorerModel, setExplorerModel] = useState('')
  const [explorerPrompt, setExplorerPrompt] = useState('Say hello in one sentence.')
  const [explorerStream, setExplorerStream] = useState(false)
  const [requestJson, setRequestJson] = useState('')
  const [responseText, setResponseText] = useState('')
  const [executing, setExecuting] = useState(false)
  const models = useQuery({
    queryKey: ['ai-models'],
    queryFn: () => api<{ data: ModelEntry[] }>('/api/ai/v1/models'),
    staleTime: 5 * 60_000,
  })
  const fleet = models.data?.data ?? []
  useEffect(() => {
    if (!explorerModel && fleet.length > 0) setExplorerModel(fleet[0]!.id)
  }, [fleet, explorerModel])
  useEffect(() => {
    setRequestJson(
      JSON.stringify(
        {
          model: explorerModel,
          stream: explorerStream,
          messages: [{ role: 'user', content: explorerPrompt || '…' }],
        },
        null,
        2,
      ),
    )
  }, [explorerModel, explorerPrompt, explorerStream])

  async function execute() {
    setExecuting(true)
    setResponseText('')
    try {
      const res = await fetch('/api/ai/v1/chat/completions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: requestJson,
      })
      const text = await res.text()
      setResponseText(`HTTP ${res.status}\n\n${text.slice(0, 4000)}`)
    } catch (err) {
      setResponseText(`Error: ${(err as Error).message}`)
    } finally {
      setExecuting(false)
    }
  }

  return (
    <div className="space-y-4">
      <section className="panel">
        <PanelHeader title="API reference" meta={<span>OpenAI-compatible</span>} />
        <div className="space-y-3 p-4 text-[13px] leading-relaxed text-zinc-400">
          <div>
            <span className="text-zinc-500">Base URL:</span>{' '}
            <code className="rounded border border-zinc-800 bg-zinc-900/60 px-1.5 py-0.5 font-mono text-[12px] text-emerald-300">{origin}/api/ai/v1</code>
          </div>
          <div>
            <span className="text-zinc-500">Auth:</span>{' '}
            <span>
              optional — anonymous requests work (the upstream providers are free &amp; keyless). Present an OnyxBase API key as <code className="font-mono text-[12px]">Authorization: Bearer &lt;key&gt;</code> for usage tracking; invalid keys are rejected with 401.
            </span>
          </div>
          <div className="grid gap-2 sm:grid-cols-2">
            <EndpointCard method="GET" path="/api/ai/v1/models" desc="Fleet + catalog listing with capabilities. ?all=true adds underlying catalog." />
            <EndpointCard method="POST" path="/api/ai/v1/chat/completions" desc="OpenAI-shaped chat completions: streaming SSE, tools, sampling params." />
            <EndpointCard method="GET" path="/api/ai/v1/providers" desc="Provider directory with model counts + health." />
            <EndpointCard method="GET" path="/api/ai/v1/status" desc="Per-provider + per-model health snapshot (in-memory)." />
          </div>
        </div>
      </section>

      <section className="panel">
        <PanelHeader title="Examples" />
        <div className="grid gap-px bg-zinc-800/60 lg:grid-cols-3">
          <ExampleBlock
            label="cURL"
            code={`curl ${origin}/api/ai/v1/chat/completions \\\n  -H "Content-Type: application/json" \\\n  -d '{"model":"onyx-astra-1","messages":[{"role":"user","content":"Hello"}]}'`}
          />
          <ExampleBlock
            label="Python (OpenAI SDK)"
            code={`from openai import OpenAI\n\nclient = OpenAI(base_url="${origin}/api/ai/v1", api_key="none")\n\nr = client.chat.completions.create(\n    model="onyx-astra-1",\n    messages=[{"role": "user", "content": "Hello"}],\n)\nprint(r.choices[0].message.content)`}
          />
          <ExampleBlock
            label="JavaScript (fetch)"
            code={`const r = await fetch("${origin}/api/ai/v1/chat/completions", {\n  method: "POST",\n  headers: { "Content-Type": "application/json" },\n  body: JSON.stringify({\n    model: "onyx-astra-1",\n    messages: [{ role: "user", content: "Hello" }],\n  }),\n});\nconst j = await r.json();\nconsole.log(j.choices[0].message.content);`}
          />
        </div>
      </section>

      <section className="panel">
        <PanelHeader title="API explorer" meta={<span>configure → inspect JSON → execute</span>} />
        <div className="grid gap-4 p-4 lg:grid-cols-2">
          <div className="space-y-3">
            <div className="space-y-1.5">
              <Label className="text-[11px] uppercase tracking-wider text-zinc-500">Model</Label>
              <Select value={explorerModel} onValueChange={setExplorerModel}>
                <SelectTrigger className="h-8 w-full">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {fleet.map((m) => (
                    <SelectItem key={m.id} value={m.id}>
                      {m.name}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
            <div className="space-y-1.5">
              <Label className="text-[11px] uppercase tracking-wider text-zinc-500">Prompt</Label>
              <Textarea value={explorerPrompt} onChange={(e) => setExplorerPrompt(e.target.value)} rows={2} />
            </div>
            <div className="flex items-center justify-between">
              <Label className="text-[13px] text-zinc-300">Stream</Label>
              <Switch checked={explorerStream} onCheckedChange={setExplorerStream} />
            </div>
            <div className="space-y-1.5">
              <Label className="text-[11px] uppercase tracking-wider text-zinc-500">Request JSON</Label>
              <pre className="max-h-40 overflow-auto rounded border border-zinc-800 bg-zinc-950/60 p-2 font-mono text-[11px] leading-relaxed text-zinc-400">{requestJson}</pre>
            </div>
            <Button size="sm" onClick={() => void execute()} disabled={executing} className="gap-1">
              <Zap className="size-3.5" /> {executing ? 'Executing…' : 'Execute'}
            </Button>
          </div>
          <div className="space-y-1.5">
            <Label className="text-[11px] uppercase tracking-wider text-zinc-500">Response</Label>
            <pre className="min-h-40 overflow-auto rounded border border-zinc-800 bg-zinc-950/60 p-2 font-mono text-[11px] leading-relaxed text-zinc-400">
              {responseText || '— execute a request to see the response —'}
            </pre>
          </div>
        </div>
      </section>
    </div>
  )
}

function EndpointCard({ method, path, desc }: { method: string; path: string; desc: string }) {
  return (
    <div className="bg-[#101013] p-3">
      <div className="flex items-center gap-2 font-mono text-[12px]">
        <span className={cn('font-semibold', method === 'GET' ? 'text-emerald-400' : 'text-amber-400')}>{method}</span>
        <span className="text-zinc-300">{path}</span>
        <CopyButton text={path} />
      </div>
      <p className="mt-1 text-[11px] leading-relaxed text-zinc-500">{desc}</p>
    </div>
  )
}

function ExampleBlock({ label, code }: { label: string; code: string }) {
  return (
    <div className="bg-[#101013] p-3">
      <div className="mb-1.5 flex items-center justify-between">
        <span className="text-[11px] font-medium uppercase tracking-wider text-zinc-500">{label}</span>
        <CopyButton text={code} />
      </div>
      <pre className="overflow-auto font-mono text-[11px] leading-relaxed text-zinc-400">{code}</pre>
    </div>
  )
}

function CopyButton({ text }: { text: string }) {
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
      title="Copy"
    >
      {copied ? <Check className="size-3.5 text-emerald-400" /> : <Copy className="size-3.5" />}
    </button>
  )
}
