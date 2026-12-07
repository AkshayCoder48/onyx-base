'use client'

import { useState, useEffect } from 'react'
import {
  BookOpen,
  Table2,
  Copy,
  Check,
  Terminal,
  Code2,
  Globe,
  Server,
  Key,
  KeyRound,
  ShieldCheck,
  HardDrive,
  Database,
  Sparkles,
  LayoutDashboard,
  FolderTree,
  Share2,
  ScrollText,
  BarChart3,
  TerminalSquare,
  Settings,
  Zap,
  Radio,
  LifeBuoy,
  Download,
  FileDown,
  Clock,
  Lock,
  Trash2,
  RefreshCw,
  Cpu,
  Lightbulb,
  Rocket,
  Blocks,
  Brain,
  FileText,
  Loader2,
  ExternalLink,
  Timer,
  History as HistoryIcon,
  Search,
  Layers,
  Archive,
  Webhook as WebhookIcon,
} from 'lucide-react'
import { PageHeader } from './shell'
import { useOnyxBase } from '@/lib/store'
import { Tabs, TabsList, TabsTrigger, TabsContent } from '@/components/ui/tabs'
import { Card } from '@/components/ui/card'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { toast } from 'sonner'

// ─────────────────────────────────────────────────────────────────────────────
// Code block with copy button + language label
// ─────────────────────────────────────────────────────────────────────────────

function CodeBlock({ code, lang }: { code: string; lang: string }) {
  const [copied, setCopied] = useState(false)
  async function copy() {
    try {
      await navigator.clipboard.writeText(code)
      setCopied(true)
      setTimeout(() => setCopied(false), 1500)
      toast.success('Copied')
    } catch {
      toast.error('Copy failed')
    }
  }
  return (
    <div className="relative rounded-md border border-zinc-800 bg-[#0c0c0f] group">
      <div className="flex items-center justify-between px-3 py-2 border-b border-zinc-800">
        <span className="text-[10px] font-mono uppercase tracking-wider text-zinc-500">{lang}</span>
        <Button size="sm" variant="ghost" className="h-7 px-2.5 text-[11px] text-zinc-300 hover:text-zinc-100 hover:bg-zinc-800/60 opacity-70 group-hover:opacity-100" onClick={copy}>
          {copied ? <><Check className="size-3 mr-1" /> Copied</> : <><Copy className="size-3 mr-1" /> Copy</>}
        </Button>
      </div>
      <pre className="font-mono text-[12px] leading-relaxed text-zinc-200 px-4 py-3 overflow-x-auto scroll-slim max-h-[420px]">
        <code>{code}</code>
      </pre>
    </div>
  )
}

// Multi-language tabs for a single operation
function MultiLangCode({ samples }: { samples: { lang: string; label: string; code: string }[] }) {
  return (
    <Tabs defaultValue={samples[0].lang}>
      <div className="overflow-x-auto scroll-slim pb-1 -mx-1 px-1">
        <TabsList className="inline-flex h-9 w-max gap-0.5">
          {samples.map((s) => (
            <TabsTrigger key={s.lang} value={s.lang} className="text-[11px] px-3 py-1.5 whitespace-nowrap">
              {s.label}
            </TabsTrigger>
          ))}
        </TabsList>
      </div>
      {samples.map((s) => (
        <TabsContent key={s.lang} value={s.lang} className="mt-2">
          <CodeBlock code={s.code} lang={s.lang} />
        </TabsContent>
      ))}
    </Tabs>
  )
}

// ─────────────────────────────────────────────────────────────────────────────
// Definition row used inside the Keys & Tokens tab
// ─────────────────────────────────────────────────────────────────────────────

function DefRow({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="grid grid-cols-1 sm:grid-cols-[140px_minmax(0,1fr)] gap-1 sm:gap-4 py-2 border-b border-border/40 last:border-0">
      <div className="text-[11px] font-mono uppercase tracking-wider text-muted-foreground/70 self-start sm:pt-0.5">
        {label}
      </div>
      <div className="text-[13px] text-foreground/90 leading-relaxed">{children}</div>
    </div>
  )
}

// ─────────────────────────────────────────────────────────────────────────────
// Endpoint card
// ─────────────────────────────────────────────────────────────────────────────

function EndpointCard({
  method,
  path,
  title,
  description,
  auth,
  children,
}: {
  method: 'GET' | 'POST' | 'PATCH' | 'DELETE'
  path: string
  title: string
  description: string
  auth?: string
  children?: React.ReactNode
}) {
  const methodColor =
    method === 'GET' ? 'border-emerald-400/25 bg-emerald-400/10 text-emerald-400'
    : method === 'POST' ? 'border-amber-400/25 bg-amber-400/10 text-amber-400'
    : method === 'PATCH' ? 'border-orange-400/25 bg-orange-400/10 text-orange-400'
    : 'border-red-400/25 bg-red-400/10 text-red-400'
  return (
    <div className="panel overflow-hidden">
      <div className="p-4 sm:p-5 space-y-3">
        <div className="flex flex-wrap items-center gap-2">
          <span className={`text-[10px] font-mono font-bold px-2 py-0.5 rounded border ${methodColor}`}>{method}</span>
          <code className="font-mono text-sm text-foreground break-all">{path}</code>
        </div>
        <div>
          <h3 className="font-semibold text-[15px]">{title}</h3>
          <p className="text-sm text-muted-foreground mt-0.5">{description}</p>
        </div>
        {auth && (
          <div className="flex items-start gap-1.5 text-[12px] text-muted-foreground bg-muted/30 rounded-md px-2.5 py-1.5">
            <Key className="size-3.5 mt-0.5 shrink-0 text-primary" />
            <span><code className="font-mono text-primary">Authorization: Bearer kv_live_…</code> — {auth}</span>
          </div>
        )}
      </div>
      {children && <div className="px-4 sm:px-5 pb-5 space-y-3">{children}</div>}
    </div>
  )
}

// ─────────────────────────────────────────────────────────────────────────────
// Feature card (dashboard tab reference)
// ─────────────────────────────────────────────────────────────────────────────

interface FeatureDef {
  icon: React.ReactNode
  title: string
  body: string
}

function FeatureCard({ icon, title, body }: FeatureDef) {
  return (
    <Card className="p-5 bg-card border-border hover:border-emerald-400/30 transition-colors h-full">
      <div className="flex items-start gap-3">
        <div className="size-9 rounded-md bg-primary/10 border border-primary/20 grid place-items-center text-primary shrink-0">
          {icon}
        </div>
        <div className="min-w-0 flex-1">
          <h3 className="font-semibold text-[15px] tracking-tight">{title}</h3>
          <p className="text-[13px] text-muted-foreground mt-1.5 leading-relaxed">{body}</p>
        </div>
      </div>
    </Card>
  )
}

// ─────────────────────────────────────────────────────────────────────────────
// Token card (Keys & Tokens tab)
// ─────────────────────────────────────────────────────────────────────────────

interface TokenDef {
  icon: React.ReactNode
  name: string
  format: string
  blurb: string
  mintedAt: string
  scope: string
  lifetime: string
  revocation: string
  example: string
  exampleLang: string
}

function TokenCard(t: TokenDef) {
  return (
    <Card className="p-5 sm:p-6 bg-card border-border">
      <div className="flex flex-wrap items-start gap-3 mb-4">
        <div className="size-9 rounded-md bg-primary/10 border border-primary/20 grid place-items-center text-primary shrink-0">
          {t.icon}
        </div>
        <div className="flex-1 min-w-0">
          <div className="flex flex-wrap items-center gap-2">
            <h3 className="font-semibold text-[15px] tracking-tight">{t.name}</h3>
            <Badge variant="outline" className="font-mono text-[11px]">{t.format}</Badge>
          </div>
          <p className="text-[13px] text-muted-foreground mt-1 leading-relaxed">{t.blurb}</p>
        </div>
      </div>

      <div className="rounded-md border border-border/40 bg-muted/20 px-3 sm:px-4 py-1 mb-4">
        <DefRow label="Minted">{t.mintedAt}</DefRow>
        <DefRow label="Scope">{t.scope}</DefRow>
        <DefRow label="Lifetime">{t.lifetime}</DefRow>
        <DefRow label="Revocation">{t.revocation}</DefRow>
      </div>

      <CodeBlock lang={t.exampleLang} code={t.example} />
    </Card>
  )
}

// ─────────────────────────────────────────────────────────────────────────────
// Single-page view — fetches /llms.txt and renders the same combined doc that
// LLMs see, so the in-app docs literally combine every tab into one page.
// ─────────────────────────────────────────────────────────────────────────────

function SinglePageView() {
  const [text, setText] = useState<string | null>(null)
  const [err, setErr] = useState<string | null>(null)
  const [copied, setCopied] = useState(false)

  useEffect(() => {
    let cancelled = false
    fetch('/llms.txt')
      .then((r) => {
        if (!r.ok) throw new Error(`/llms.txt returned ${r.status}`)
        return r.text()
      })
      .then((t) => { if (!cancelled) setText(t) })
      .catch((e) => { if (!cancelled) setErr(String(e?.message ?? e)) })
    return () => { cancelled = true }
  }, [])

  async function copyAll() {
    if (!text) return
    try {
      await navigator.clipboard.writeText(text)
      setCopied(true)
      setTimeout(() => setCopied(false), 2000)
      toast.success('Copied — paste into your favourite LLM')
    } catch {
      toast.error('Copy failed')
    }
  }

  if (err) {
    return (
      <Card className="p-5 bg-card border-border">
        <div className="flex items-center gap-2.5 text-red-400">
          <FileText className="size-4" />
          <span className="text-sm font-medium">Failed to load /llms.txt</span>
        </div>
        <p className="text-[13px] text-muted-foreground mt-2">{err}</p>
      </Card>
    )
  }

  if (text === null) {
    return (
      <Card className="p-8 bg-card border-border grid place-items-center">
        <div className="flex items-center gap-2.5 text-muted-foreground">
          <Loader2 className="size-4 animate-spin" />
          <span className="text-sm">Loading combined doc from /llms.txt…</span>
        </div>
      </Card>
    )
  }

  return (
    <div className="space-y-4">
      <Card className="p-4 bg-primary/5 border-primary/20">
        <div className="flex flex-wrap items-center gap-3 justify-between">
          <div className="flex items-start gap-2.5">
            <FileText className="size-4 text-primary mt-0.5 shrink-0" />
            <div className="text-sm space-y-1">
              <p className="font-medium text-foreground">One page, every tab combined</p>
              <p className="text-muted-foreground text-[12.5px] leading-relaxed">
                This is the exact same content served at{' '}
                <code className="font-mono text-primary">/llms.txt</code> — the llmstxt.org
                convention. It combines Overview, Keys &amp; Tokens, Features, REST API, CLI,
                Realtime, Telegram durability, and Roadmap into a single linear doc.
              </p>
            </div>
          </div>
          <Button variant="outline" size="sm" onClick={copyAll} className="gap-1.5 shrink-0">
            {copied
              ? <><Check className="size-3.5 text-emerald-400" /> Copied</>
              : <><Copy className="size-3.5" /> Copy all</>}
          </Button>
        </div>
      </Card>

      <Card className="p-0 bg-card border-border overflow-hidden">
        <div className="flex items-center justify-between px-4 py-2 border-b border-border/40 bg-muted/30">
          <div className="flex items-center gap-2 text-[12px] text-muted-foreground">
            <FileText className="size-3.5" />
            <span className="font-mono">/llms.txt</span>
            <span className="text-muted-foreground/60">·</span>
            <span>{(text.length / 1024).toFixed(1)} KB · markdown</span>
          </div>
          <a
            href="/llms.txt"
            target="_blank"
            rel="noreferrer"
            className="text-[12px] text-primary hover:underline"
          >
            Open raw →
          </a>
        </div>
        <pre className="max-h-[70vh] overflow-auto scroll-slim p-5 text-[12px] leading-relaxed font-mono text-foreground/90 whitespace-pre-wrap break-words">
{text}
        </pre>
      </Card>
    </div>
  )
}

// ─────────────────────────────────────────────────────────────────────────────
// Main Docs view
// ─────────────────────────────────────────────────────────────────────────────


/** The flat /api/* surface rendered from the live OpenAPI registry (the
 *  same single source that generates /llms.txt + /llms-full.txt). */
function UnifiedApiTable() {
  const [rows, setRows] = useState<Array<{ method: string; path: string; summary: string }>>([])
  useEffect(() => {
    fetch('/openapi.json')
      .then((r) => r.json())
      .then((spec) => {
        const out: Array<{ method: string; path: string; summary: string }> = []
        for (const [path, ops] of Object.entries((spec?.paths ?? {}) as Record<string, Record<string, { summary?: string }>>)) {
          for (const [method, op] of Object.entries(ops)) {
            out.push({ method: method.toUpperCase(), path, summary: op.summary ?? '' })
          }
        }
        out.sort((a, b) => a.path.localeCompare(b.path) || a.method.localeCompare(b.method))
        setRows(out)
      })
      .catch(() => setRows([]))
  }, [])
  const color = (m: string) => (m === 'GET' ? '#10b981' : m === 'POST' ? '#6366f1' : m === 'PUT' || m === 'PATCH' ? '#f59e0b' : '#ef4444')
  return (
    <div className="mt-4 overflow-x-auto scroll-slim">
      <table className="w-full text-[12.5px] border border-zinc-800 rounded-md overflow-hidden">
        <thead>
          <tr className="bg-zinc-900/60 text-zinc-400">
            <th className="text-left px-3 py-2 font-medium">Method</th>
            <th className="text-left px-3 py-2 font-medium">Path</th>
            <th className="text-left px-3 py-2 font-medium">Description</th>
          </tr>
        </thead>
        <tbody className="text-zinc-300">
          {rows.map((r) => (
            <tr key={r.method + r.path} className="border-t border-zinc-800/60">
              <td className="px-3 py-2 font-mono text-[11px] font-bold" style={{ color: color(r.method) }}>{r.method}</td>
              <td className="px-3 py-2 font-mono text-[11.5px] text-zinc-200">{r.path}</td>
              <td className="px-3 py-2 text-zinc-500">{r.summary}</td>
            </tr>
          ))}
          {rows.length === 0 && (
            <tr><td colSpan={3} className="px-3 py-4 text-center text-zinc-500 text-[12px]">Loading the endpoint registry…</td></tr>
          )}
        </tbody>
      </table>
    </div>
  )
}

export function DocsView() {
  const apiKey = useOnyxBase((s) => s.apiKey)
  const userId = useOnyxBase((s) => s.user?.userId)
  const maskedKey = apiKey ? `${apiKey.slice(0, 12)}…${apiKey.slice(-4)}` : 'kv_live_xxxxxxxx'
  const keyForCode = apiKey || 'kv_live_YOUR_API_KEY'
  // Use the actual hosted origin — never localhost. Falls back to a relative
  // path (empty string) during SSR; the browser always has window.location.
  const apiBase = typeof window !== 'undefined' ? window.location.origin : ''

  // "Copy for LLMs" — fetches /llms.txt (the llmstxt.org convention) and writes
  // the markdown to the clipboard so a user can paste it straight into an LLM.
  const [llmCopied, setLlmCopied] = useState(false)
  async function copyForLlms() {
    try {
      const r = await fetch('/llms.txt')
      if (!r.ok) throw new Error(`/llms.txt returned ${r.status}`)
      const text = await r.text()
      await navigator.clipboard.writeText(text)
      setLlmCopied(true)
      setTimeout(() => setLlmCopied(false), 2000)
      toast.success('Copied — paste into your favourite LLM')
    } catch {
      toast.error('Copy failed — try fetching /llms.txt directly')
    }
  }

  return (
    <div className="space-y-6">
      <PageHeader
        title="Docs"
        description="Everything you need to use Onyx Base — keys & tokens, every dashboard feature, the REST API, the privacy-first Email Automation API, the CLI, realtime, and Telegram-backed durability. Open the Single page tab to see all of it combined into one LLM-friendly doc."
        actions={
          <>
            <Button
              variant="outline"
              size="sm"
              className="gap-1.5"
              onClick={() => window.open('/docs', '_blank', 'noopener')}
              title="Public documentation — shareable, no login needed"
            >
              <ExternalLink className="size-3.5 text-primary" /> Public docs
            </Button>
            <Button variant="outline" size="sm" onClick={copyForLlms} className="gap-1.5">
              {llmCopied
                ? <><Check className="size-3.5 text-emerald-400" /> Copied for LLMs</>
                : <><Sparkles className="size-3.5 text-primary" /> Copy for LLMs</>}
            </Button>
          </>
        }
      />

      <Tabs defaultValue="overview" className="space-y-6">
        <div className="overflow-x-auto scroll-slim -mx-1 px-1">
          <TabsList className="inline-flex h-10 w-max gap-0.5">
            <TabsTrigger value="single" className="text-[12px] px-3 whitespace-nowrap gap-1.5 bg-primary/10">
              <FileText className="size-3.5 text-primary" /> Single page
            </TabsTrigger>
            <TabsTrigger value="overview" className="text-[12px] px-3 whitespace-nowrap gap-1.5">
              <Globe className="size-3.5" /> Overview
            </TabsTrigger>
            <TabsTrigger value="keys" className="text-[12px] px-3 whitespace-nowrap gap-1.5">
              <KeyRound className="size-3.5" /> Keys & Tokens
            </TabsTrigger>
            <TabsTrigger value="features" className="text-[12px] px-3 whitespace-nowrap gap-1.5">
              <Sparkles className="size-3.5" /> Features
            </TabsTrigger>
            <TabsTrigger value="unified" className="text-[12px] px-3 whitespace-nowrap gap-1.5 bg-primary/10">
              <Globe className="size-3.5 text-primary" /> Unified API
            </TabsTrigger>
            <TabsTrigger value="api" className="text-[12px] px-3 whitespace-nowrap gap-1.5">
              <Server className="size-3.5" /> REST API
            </TabsTrigger>
            <TabsTrigger value="fusion" className="text-[12px] px-3 whitespace-nowrap gap-1.5">
              <Blocks className="size-3.5" /> Fusion API
            </TabsTrigger>
            <TabsTrigger value="ai" className="text-[12px] px-3 whitespace-nowrap gap-1.5">
              <Sparkles className="size-3.5" /> AI API
            </TabsTrigger>
            <TabsTrigger value="cli" className="text-[12px] px-3 whitespace-nowrap gap-1.5">
              <Terminal className="size-3.5" /> CLI
            </TabsTrigger>
            <TabsTrigger value="realtime" className="text-[12px] px-3 whitespace-nowrap gap-1.5">
              <Radio className="size-3.5" /> Realtime
            </TabsTrigger>
            <TabsTrigger value="telegram" className="text-[12px] px-3 whitespace-nowrap gap-1.5">
              <LifeBuoy className="size-3.5" /> Telegram durability
            </TabsTrigger>
            <TabsTrigger value="roadmap" className="text-[12px] px-3 whitespace-nowrap gap-1.5">
              <Rocket className="size-3.5" /> Roadmap
            </TabsTrigger>
          </TabsList>
        </div>

        {/* ───────────────────────── Single page (combined) ───────────────────────── */}
        <TabsContent value="single" className="space-y-5">
          <SinglePageView />
        </TabsContent>

        {/* ───────────────────────── Overview ───────────────────────── */}
        <TabsContent value="overview" className="space-y-5">
          <Card className="p-5 sm:p-6 bg-card border-border">
            <div className="flex items-start gap-3 mb-3">
              <div className="size-9 rounded-md bg-primary/10 border border-primary/20 grid place-items-center text-primary shrink-0">
                <BookOpen className="size-4" />
              </div>
              <div>
                <h2 className="text-lg font-semibold tracking-tight">What is Onyx Base?</h2>
                <p className="text-sm text-muted-foreground mt-0.5">A Supabase-style developer platform with no database to provision.</p>
              </div>
            </div>
            <p className="text-[14px] text-foreground/90 leading-relaxed">
              Onyx Base is a key-value store <strong>and</strong> file store that lives inside Telegram. Every record
              you set, every file you upload, and every API-key mutation is mirrored into a private Telegram chat —
              that mirror is the durable substrate. A fast in-memory + JSON-on-disk index serves reads, a Socket.io
              mini-service pushes <code className="font-mono text-primary">record:changed</code> events to the dashboard
              in real time, and a single REST surface (<code className="font-mono text-primary">/v1/*</code>) plus a
              zero-dependency CLI (<code className="font-mono text-primary">onyx</code>) cover the developer surface.
              You bring a Telegram Bot Token + Chat ID (or just use the built-in server-side bot), and you get an
              unlimited, free database and file store with a real-time web dashboard on top.
            </p>
          </Card>

          <div className="grid sm:grid-cols-3 gap-3">
            <Card className="p-4 bg-primary/5 border-primary/20">
              <Zap className="size-5 text-primary mb-2" />
              <div className="font-semibold text-[14px]">Unlimited & free</div>
              <p className="text-[12.5px] text-muted-foreground mt-1 leading-relaxed">
                No storage caps, no API-call quotas, no collection limits, no &quot;contact sales&quot; wall. The only
                cost is your own Telegram bot — talk to <a href="https://t.me/BotFather" target="_blank" rel="noreferrer" className="text-primary hover:underline">@BotFather</a>, it&apos;s free.
              </p>
            </Card>
            <Card className="p-4 bg-primary/5 border-primary/20">
              <LifeBuoy className="size-5 text-primary mb-2" />
              <div className="font-semibold text-[14px]">Telegram-backed</div>
              <p className="text-[12.5px] text-muted-foreground mt-1 leading-relaxed">
                Your full data and audit log live in your Telegram chat. Stop using Onyx Base tomorrow and your database
                is still sitting there, fully readable.
              </p>
            </Card>
            <Card className="p-4 bg-primary/5 border-primary/20">
              <ShieldCheck className="size-5 text-primary mb-2" />
              <div className="font-semibold text-[14px]">Stateless server</div>
              <p className="text-[12.5px] text-muted-foreground mt-1 leading-relaxed">
                The server keeps a fast local index but holds no identity state of its own — every request is
                authenticated via your Bearer API key. Clear your browser session and you&apos;re signed out, no
                server-side logout needed.
              </p>
            </Card>
          </div>

          <Card className="p-5 sm:p-6 bg-card border-border">
            <h3 className="font-semibold text-[15px] mb-2">Architecture in one paragraph</h3>
            <p className="text-[13.5px] text-muted-foreground leading-relaxed">
              <strong className="text-foreground">Clients</strong> (browser dashboard, the <code className="font-mono text-primary">onyx</code> CLI,
              or any HTTP library) talk to a single Next.js API core. The core writes to an in-memory store + a
              JSON-on-disk cache for fast reads, then <strong className="text-foreground">mirrors every mutation</strong>{' '}
              (set / delete / api-key / collection / file upload / share token) into a private Telegram chat as a
              structured message. An identity manifest — the small JSON document that ties your <code className="font-mono text-primary">userId</code> to
              your <code className="font-mono text-primary">apiKey</code> hash and collection list — is <strong className="text-foreground">pinned</strong>{' '}
              to the chat after every identity mutation, which is what lets the platform self-heal after a full reset. A
              Socket.io mini-service (port 3003) fans <code className="font-mono text-primary">record:changed</code> events out to
              every connected dashboard so the UI updates without polling.
            </p>
            <div className="mt-3 flex flex-wrap items-center gap-2 text-[11px] font-mono text-muted-foreground/80">
              <Badge variant="outline" className="border-primary/30 text-primary">browser</Badge>
              <span>·</span>
              <Badge variant="outline" className="border-primary/30 text-primary">CLI</Badge>
              <span>·</span>
              <Badge variant="outline" className="border-primary/30 text-primary">HTTP</Badge>
              <span className="mx-1">→</span>
              <Badge variant="outline">Next.js API core</Badge>
              <span className="mx-1">→</span>
              <Badge variant="outline">in-memory + JSON index</Badge>
              <span>+</span>
              <Badge variant="outline">Telegram mirror</Badge>
              <span>+</span>
              <Badge variant="outline">Socket.io</Badge>
            </div>
          </Card>
        </TabsContent>

        {/* ───────────────────────── Keys & Tokens ───────────────────────── */}
        <TabsContent value="keys" className="space-y-5">
          <Card className="p-4 bg-primary/5 border-primary/20">
            <div className="flex gap-3">
              <div className="size-9 rounded-md bg-primary/10 border border-primary/30 grid place-items-center shrink-0">
                <KeyRound className="size-4 text-primary" />
              </div>
              <div className="text-sm space-y-1.5">
                <p className="font-medium text-foreground">Three credential types, three threat models</p>
                <p className="text-muted-foreground text-[13px] leading-relaxed">
                  Onyx Base uses three distinct token types — your master <strong>API key</strong> (full access, never
                  public), scoped <strong>share tokens</strong> (safe in public HTML), and short-lived signed{' '}
                  <strong>download tokens</strong> (per-file, ~1 hour). Each one is minted, scoped, and revoked
                  independently. Treat them like different keys on your keyring: the API key opens the front door, share
                  tokens are the spare that only works on the garage, download tokens are an AirBnB-style temporary
                  code that expires by itself.
                </p>
              </div>
            </div>
          </Card>

          {/* API key */}
          <TokenCard
            icon={<KeyRound className="size-4" />}
            name="API Key"
            format="kv_live_…"
            blurb="Your master credential. The Bearer token used by the dashboard, the CLI, and every REST call. Grants full read/write access to everything you own by default — and can be scoped, rate-limited, time-limited, and allowlisted down to a least-privilege credential (see the per-key restrictions card below)."
            mintedAt="Minted in the dashboard → API Keys tab (or returned once at signup). Shown exactly once at creation — copy it before closing the dialog. The full plaintext is never retrievable after creation."
            scope="Full account access by default: every collection, every key, every file, every share token, every log. Mint with a non-empty scopes array (read, write, delete, files, collections, export) to limit the key to those capabilities."
            lifetime="No expiry by default. Lives until you revoke it. Optionally pass an ISO expiresAt to mint a time-limited key. Stored as a salted hash on the server."
            revocation="Revoke instantly from the API Keys tab (DELETE /api/dashboard/api-keys/:id). The key stops authenticating on the very next request."
            exampleLang="http"
            example={`# Every /v1/* and /api/dashboard/* request carries this header:
Authorization: Bearer ${keyForCode}

# Example: set a value
curl -X POST ${apiBase}/v1/set \\
  -H "Authorization: Bearer ${keyForCode}" \\
  -H "Content-Type: application/json" \\
  -d '{"key":"coins","value":500}'`}
          />

          {/* Per-key scopes, rate limits, expiry, allowlists */}
          <Card className="p-5 sm:p-6 bg-card border-border">
            <div className="flex items-center gap-2.5 mb-3">
              <ShieldCheck className="size-4 text-primary" />
              <div>
                <h3 className="font-semibold text-[15px]">Per-key scopes, rate limits, expiry &amp; allowlists</h3>
                <p className="text-[12.5px] text-muted-foreground mt-0.5">
                  Lock a key down to exactly what it needs. Backward compatible — empty scopes = full access.
                </p>
              </div>
            </div>
            <p className="text-[13.5px] text-foreground/90 leading-relaxed mb-4">
              Every <code className="font-mono text-primary">kv_live_…</code> key carries five optional restriction
              fields. Empty / null = unrestricted (the default, and the behavior of every key minted before this feature
              shipped). Setting any of them turns the key into a least-privilege credential — perfect for handing a
              production app a write-only key, capping a public widget at 100 req/min, or expiring a contractor&apos;s
              access at year-end.
            </p>

            <div className="rounded-md border border-border/40 bg-muted/20 px-4 py-1 mb-4">
              <DefRow label="scopes">
                Array of <code className="font-mono text-primary">read</code>,{' '}
                <code className="font-mono text-primary">write</code>,{' '}
                <code className="font-mono text-primary">delete</code>,{' '}
                <code className="font-mono text-primary">files</code>,{' '}
                <code className="font-mono text-primary">collections</code>,{' '}
                <code className="font-mono text-primary">export</code>. Empty / omitted = full
                access (all 6). Pick any subset for least-privilege keys.
              </DefRow>
              <DefRow label="expiresAt">
                ISO 8601 timestamp; <code className="font-mono">null</code> = never. After it
                passes, the key returns <code className="font-mono">401 key_expired</code>.
              </DefRow>
              <DefRow label="collectionAllowList">
                String array of collection names. Empty / omitted = all collections. When
                non-empty, requests to other collections return{' '}
                <code className="font-mono">403 collection_not_allowed</code>.
              </DefRow>
              

              <DefRow label="rateLimitPerMin">
                Max requests per 60-second sliding window. <code className="font-mono">null</code>{' '}
                / <code className="font-mono">0</code> = unlimited. Breach returns{' '}
                <code className="font-mono">429 rate_limited</code> with a{' '}
                <code className="font-mono">Retry-After</code> header.
              </DefRow>
              <DefRow label="rateLimitMbPerDay">
                Max megabytes written per UTC day (sum of write-path bytes).{' '}
                <code className="font-mono">null</code> / <code className="font-mono">0</code> = unlimited.
                Breach returns <code className="font-mono">429 daily_quota_exceeded</code> with a{' '}
                <code className="font-mono">Retry-After</code> header (seconds to UTC midnight).
              </DefRow>
            </div>

            <div className="grid sm:grid-cols-2 gap-3 mb-4">
              <div className="rounded-md border border-sky-400/25 bg-sky-400/10 p-3">
                <div className="text-[11px] font-mono uppercase tracking-wider text-sky-400 mb-1">read</div>
                <p className="text-[12px] text-muted-foreground leading-relaxed">
                  <code className="font-mono">GET /v1/get/:key</code>, <code className="font-mono">/v1/list</code>,{' '}
                  <code className="font-mono">/v1/stats</code>, <code className="font-mono">/v1/logs</code>,{' '}
                  <code className="font-mono">/v1/health</code>, <code className="font-mono">/v1/whoami</code>,{' '}
                  <code className="font-mono">GET /v1/collections</code>.
                </p>
              </div>
              <div className="rounded-md border border-amber-400/25 bg-amber-400/10 p-3">
                <div className="text-[11px] font-mono uppercase tracking-wider text-amber-400 mb-1">write</div>
                <p className="text-[12px] text-muted-foreground leading-relaxed">
                  <code className="font-mono">POST /v1/set</code>. Pairs naturally with{' '}
                  <code className="font-mono">read</code> for a typical app backend key.
                </p>
              </div>
              <div className="rounded-md border border-red-400/25 bg-red-400/10 p-3">
                <div className="text-[11px] font-mono uppercase tracking-wider text-red-400 mb-1">delete</div>
                <p className="text-[12px] text-muted-foreground leading-relaxed">
                  <code className="font-mono">DELETE /v1/delete/:key</code>. Issue separately so a
                  read/write key can&apos;t destroy data.
                </p>
              </div>
              <div className="rounded-md border border-amber-400/25 bg-amber-400/10 p-3">
                <div className="text-[11px] font-mono uppercase tracking-wider text-amber-400 mb-1">files</div>
                <p className="text-[12px] text-muted-foreground leading-relaxed">
                  <code className="font-mono">/v1/files/*</code> — upload, list, metadata, link
                  mint/revoke, delete, and the public download proxy.
                </p>
              </div>
              

              <div className="rounded-md border border-primary/30 bg-primary/10 p-3">
                <div className="text-[11px] font-mono uppercase tracking-wider text-primary mb-1">collections · export</div>
                <p className="text-[12px] text-muted-foreground leading-relaxed">
                  <code className="font-mono">/v1/collections/*</code> (create / delete / detail) and{' '}
                  <code className="font-mono">GET /v1/export</code>. Use to gate destructive
                  collection ops and full-database dumps.
                </p>
              </div>
            </div>

            <div className="rounded-md border border-red-400/25 bg-red-500/10 p-3 mb-4">
              <div className="text-[11px] font-mono uppercase tracking-wider text-red-400 mb-1.5">
                Authorize() error responses
              </div>
              <div className="text-[12px] text-muted-foreground leading-relaxed space-y-1">
                <div><code className="font-mono">401 key_expired</code> — <code className="font-mono">expiresAt</code> is in the past.</div>
                <div><code className="font-mono">403 insufficient_scope</code> — key&apos;s scopes array is non-empty and doesn&apos;t include the route&apos;s required scope.</div>
                <div><code className="font-mono">403 collection_not_allowed</code> — key has a non-empty collection allowlist and the request hits a different collection.</div>
                <div><code className="font-mono">403 table_not_allowed</code> — key has a non-empty table allowlist and the request hits a different table.</div>
                <div><code className="font-mono">429 rate_limited</code> — per-minute count exceeded. <code className="font-mono">Retry-After</code> set.</div>
                <div><code className="font-mono">429 daily_quota_exceeded</code> — daily MB quota exceeded. <code className="font-mono">Retry-After</code> set (seconds to UTC midnight).</div>
              </div>
            </div>

            <CodeBlock lang="bash" code={`# Mint a least-privilege key for a public widget:
# read+write only, 100 req/min, 50 MB/day writes, expiring end-of-2026.
curl -X POST ${apiBase}/api/dashboard/api-keys \\
  -H "Authorization: Bearer ${keyForCode}" \\
  -H "Content-Type: application/json" \\
  -d '{"name":"widget","scopes":["read","write"],"rateLimitPerMin":100,"rateLimitMbPerDay":50,"expiresAt":"2026-12-31T23:59:59.000Z"}'

# Tighten an existing key: drop to read-only and scope it to one collection.
curl -X PATCH ${apiBase}/api/dashboard/api-keys/abc123 \\
  -H "Authorization: Bearer ${keyForCode}" \\
  -H "Content-Type: application/json" \\
  -d '{"scopes":["read"],"collectionAllowList":["visits"]}'`} />
          </Card>

          {/* Self-healing note for the API key */}
          <Card className="p-4 bg-card border-border">
            <div className="flex gap-3">
              <div className="size-9 rounded-md bg-primary/10 border border-primary/20 grid place-items-center shrink-0">
                <RefreshCw className="size-4 text-primary" />
              </div>
              <div className="text-sm space-y-1.5">
                <p className="font-medium text-foreground">Survives a full local-store wipe</p>
                <p className="text-muted-foreground text-[13px] leading-relaxed">
                  Your API key still works even if the server&apos;s local database and JSON cache are completely wiped.
                  On a cache-miss, the auth layer fetches the <strong>pinned identity manifest</strong> from Telegram,
                  rehydrates your user + API key records into the local store, and retries — all transparently. The
                  manifest lives in Telegram; the key matches it; you authenticate. See the <em>Telegram durability</em>{' '}
                  tab for the full self-healing flow.
                </p>
              </div>
            </div>
          </Card>

          {/* Share token */}
          <TokenCard
            icon={<Share2 className="size-4" />}
            name="Share Token"
            format="st_…"
            blurb="A public, scoped, rate-limited, expiring, revocable credential that wraps exactly one (collection, key) pair. Safe to embed in source-visible HTML (CodePen, static sites, browser extensions)."
            mintedAt="Minted in the dashboard → Public Share tab (POST /api/dashboard/share-tokens). Choose mode (read / write / readwrite), allowed ops, rate limit, and TTL."
            scope="One (collection, key) pair. A read token can only read that one key; a write token can only mutate that one key. It cannot touch anything else in your account."
            lifetime="Optional TTL (in minutes). No TTL = never expires. Rate-limited per IP, per minute. Revoke at any time."
            revocation="Revoke instantly from the Public Share tab (DELETE /api/dashboard/share-tokens/:id). The public URL returns 404 on the very next request. Cannot be undone — create a new token and update your HTML."
            exampleLang="http"
            example={`# Read token (mode: read) — public, no auth header
curl ${apiBase}/v1/share/st_YOUR_READ_TOKEN
# → {"ok":true,"key":"visits","value":42,"type":"number"}

# Write token (mode: write, allowedOps: ["incr"]) — public, no auth
curl -X POST ${apiBase}/v1/write/st_YOUR_WRITE_TOKEN \\
  -H "Content-Type: application/json" \\
  -d '{"op":"incr","amount":1}'
# → {"ok":true,"op":"incr","value":43,"previous":42,"type":"number"}`}
          />

          {/* Share token modes & options */}
          <Card className="p-5 sm:p-6 bg-card border-border">
            <div className="flex items-center gap-2.5 mb-3">
              <ShieldCheck className="size-4 text-primary" />
              <h3 className="font-semibold text-[15px]">Share token modes & options</h3>
            </div>
            <div className="grid sm:grid-cols-3 gap-3 mb-4">
              <div className="rounded-md border border-sky-400/25 bg-sky-400/10 p-3">
                <Badge variant="outline" className="border-sky-400/25 bg-sky-400/10 text-sky-400 uppercase text-[10px]">Read</Badge>
                <p className="text-[12px] text-muted-foreground mt-2 leading-relaxed">
                  <code className="font-mono">GET /v1/share/:token</code>. Returns the value, type, and updatedAt. Cannot mutate. Pairs with a separate write token if you need both.
                </p>
              </div>
              <div className="rounded-md border border-amber-400/25 bg-amber-400/10 p-3">
                <Badge variant="outline" className="border-amber-400/25 bg-amber-400/10 text-amber-400 uppercase text-[10px]">Write</Badge>
                <p className="text-[12px] text-muted-foreground mt-2 leading-relaxed">
                  <code className="font-mono">POST /v1/write/:token</code>. Mutate only — set / incr / append. Cannot read the value back. Use a second read token for that.
                </p>
              </div>
              <div className="rounded-md border border-primary/30 bg-primary/10 p-3">
                <Badge variant="outline" className="border-primary/30 bg-primary/10 text-primary uppercase text-[10px]">Read + Write</Badge>
                <p className="text-[12px] text-muted-foreground mt-2 leading-relaxed">
                  Both endpoints work. Convenient for embedded widgets that read AND mutate (e.g. a vote button that increments and displays the new count).
                </p>
              </div>
            </div>
            <div className="rounded-md border border-border/40 bg-muted/20 px-4 py-1">
              <DefRow label="Allowed ops">
                <code className="font-mono text-primary">set</code>, <code className="font-mono text-primary">incr</code>,{' '}
                <code className="font-mono text-primary">append</code>. Pick any subset for write modes. An incr-only
                token can&apos;t overwrite the value.
              </DefRow>
              <DefRow label="Max value length">
                Caps the byte length of <code className="font-mono">set</code> and <code className="font-mono">append</code> bodies.
                Default <code className="font-mono">4096</code>; <code className="font-mono">0</code> = unlimited.
              </DefRow>
              <DefRow label="Incr bounds">
                <code className="font-mono text-primary">incrMin</code> / <code className="font-mono text-primary">incrMax</code> clamp
                the result of <code className="font-mono">incr</code> so a runaway counter can&apos;t escape its range.
              </DefRow>
              <DefRow label="Rate limit">
                Per-IP, per-minute. <code className="font-mono">0</code> or unset = unlimited. Default <code className="font-mono">30</code>.
              </DefRow>
              <DefRow label="TTL">
                Minutes until the token auto-disables. <code className="font-mono">0</code> or unset = never. After
                expiry, the public URL returns <code className="font-mono">410 Gone</code>.
              </DefRow>
              <DefRow label="URLs">
                Each token comes with a <code className="font-mono text-primary">readUrl</code> (for read / readwrite
                modes) and a <code className="font-mono text-primary">writeUrl</code> (for write / readwrite modes) —
                copy-paste-ready.
              </DefRow>
            </div>
          </Card>

          {/* Download token */}
          <TokenCard
            icon={<FileDown className="size-4" />}
            name="Download Token"
            format="expiresAt.sig (HMAC-SHA256)"
            blurb="A signed, 55-minute, per-file token that lets anyone holding the link download one specific file — public or private. The signature IS the credential."
            mintedAt="Auto-minted when you click 'Get link' on a file row (POST /v1/files/:id/link or /api/files/:id/link). Returned alongside the Telegram cloud URL and the proxy URL."
            scope="Exactly one file (by its internal fileId). Cannot be used to download any other file, list files, or read KV data."
            lifetime="55 minutes (just under Telegram's ~1-hour getFile URL expiry). Never auto-refreshed — the user must click 'Get link' again after expiry."
            revocation="Revoke drops the cached Telegram URL on our side (POST /v1/files/:id/revoke). The signature itself can't be revoked, but the underlying Telegram getFile URL it points at expires on its own ~1-hour clock."
            exampleLang="http"
            example={`# Click "Get link" on a file → returns a signed URL on your origin:
#   https://${typeof window !== 'undefined' ? window.location.host : 'your-app'}/f/f_a1b2c3...?t=1735900000000.7e3a9f...&e=1735900000000

# Anyone with the URL can download the file — no auth header:
curl -L -o report.pdf \\
  "${apiBase}/f/f_a1b2c3...?t=1735900000000.7e3a9f...&e=1735900000000"

# After 55 minutes the signature is rejected. Re-click "Get link".`}
          />

          <Card className="p-4 bg-card border-border">
            <div className="flex gap-3">
              <div className="size-9 rounded-md bg-primary/10 border border-primary/20 grid place-items-center shrink-0">
                <Lock className="size-4 text-primary" />
              </div>
              <div className="text-sm space-y-1.5">
                <p className="font-medium text-foreground">Why the signature is the credential</p>
                <p className="text-muted-foreground text-[13px] leading-relaxed">
                  The token is <code className="font-mono">{`<expiresAt>.<HMAC-SHA256(fileId:expiresAt, CLOUDKV_SECRET)>`}</code>.
                  The server verifies the HMAC with a constant-time comparison and checks the expiry — no database
                  lookup, no session. That means the link works for <strong>both public and private files</strong>{' '}
                  (the signature is the credential, not the file&apos;s visibility flag), works from anywhere in the
                  world, and never exposes the Telegram bot token (the URL is on your origin; the server proxies the
                  bytes out of Telegram behind the scenes using a cached getFile URL).
                </p>
              </div>
            </div>
          </Card>

          {/* ─── Session sub-section ─── */}
          <Card className="p-5 sm:p-6 bg-card border-border">
            <div className="flex items-center gap-2.5 mb-4">
              <Cpu className="size-4 text-primary" />
              <div>
                <h3 className="font-semibold text-[15px]">Session — <code className="font-mono text-[13px] text-primary">cloudkv-session</code></h3>
                <p className="text-[12.5px] text-muted-foreground mt-0.5">The browser-side session store. The server is stateless.</p>
              </div>
            </div>

            <p className="text-[13.5px] text-foreground/90 leading-relaxed mb-3">
              The dashboard stores your session in <code className="font-mono text-primary">localStorage</code> under the
              key <code className="font-mono text-primary">cloudkv-session</code> — a Zustand-persisted store. It
              contains:
            </p>

            <div className="rounded-md border border-border/40 bg-muted/20 px-4 py-1 mb-4">
              <DefRow label="apiKey">
                Your <code className="font-mono text-primary">kv_live_…</code> master API key. Sent as the Bearer header
                on every dashboard request.
              </DefRow>
              <DefRow label="user">
                Your profile: <code className="font-mono">userId</code>, <code className="font-mono">name</code>,{' '}
                <code className="font-mono">plan</code>, <code className="font-mono">counts</code>{' '}
                (records / collections / apiKeys / logs), and <code className="font-mono">isAdmin</code>.
              </DefRow>
              <DefRow label="activeView">
                Which dashboard tab you&apos;re on (<code className="font-mono">overview</code>,{' '}
                <code className="font-mono">database</code>, <code className="font-mono">collections</code>, …). Persists
                across reloads.
              </DefRow>
              <DefRow label="activeCollection">
                The currently-selected collection (defaults to <code className="font-mono">default</code>).
              </DefRow>
              <DefRow label="useAdminMode">
                <code className="font-mono">true</code> when an admin user wants the admin console;{' '}
                <code className="font-mono">false</code> for the regular dashboard. Only meaningful when{' '}
                <code className="font-mono">user.isAdmin</code> is true.
              </DefRow>
            </div>

            <div className="rounded-md border border-primary/20 bg-primary/5 p-4 space-y-2">
              <p className="text-[13px] text-foreground">
                <strong>This is a LOCAL session.</strong> The server has no session table, no session cookie, no
                &quot;logged in users&quot; list. Every request is authenticated statelessly via the Bearer API key
                header. That means:
              </p>
              <ul className="text-[13px] text-muted-foreground space-y-1.5 list-disc pl-5">
                <li><strong className="text-foreground">Clearing <code className="font-mono">localStorage</code> = signed out.</strong> There is no server-side logout endpoint because there is no server-side session.</li>
                <li><strong className="text-foreground">The session never leaves the browser.</strong> Only the API key travels in the Authorization header on each request — the rest of the session state (activeView, activeCollection, useAdminMode) is purely client-side UI state.</li>
                <li><strong className="text-foreground">Signing out</strong> calls <code className="font-mono">clearSession()</code>, which wipes <code className="font-mono">apiKey</code>, <code className="font-mono">user</code>, and resets <code className="font-mono">activeView</code> / <code className="font-mono">activeCollection</code> / <code className="font-mono">useAdminMode</code> to defaults.</li>
                <li><strong className="text-foreground">The API key persists in localStorage</strong> across browser restarts. If you share the device, sign out when you&apos;re done. The key itself is still valid on the server until you revoke it from the API Keys tab.</li>
              </ul>
            </div>

            <div className="mt-3">
              <CodeBlock lang="javascript" code={`// Inspecting the session from the browser console:
const session = JSON.parse(localStorage.getItem('cloudkv-session') || '{}')
console.log(session.state)
// → {
//     apiKey: "kv_live_abc123…",
//     user: { userId: "usr_xxx", name: "Ada", plan: "free",
//            counts: { records: 4, collections: 2, apiKeys: 1, logs: 12 },
//            isAdmin: false },
//     activeView: "database",
//     activeCollection: "default",
//     useAdminMode: true
//   }

// Signing out = wipe this one key:
localStorage.removeItem('cloudkv-session')`} />
            </div>
          </Card>
        </TabsContent>

        {/* ───────────────────────── Features ───────────────────────── */}
        <TabsContent value="features" className="space-y-5">
          <Card className="p-4 bg-primary/5 border-primary/20">
            <div className="flex gap-3">
              <div className="size-9 rounded-md bg-primary/10 border border-primary/30 grid place-items-center shrink-0">
                <Sparkles className="size-4 text-primary" />
              </div>
              <div className="text-sm space-y-1.5">
                <p className="font-medium text-foreground">Twelve tabs, one platform</p>
                <p className="text-muted-foreground text-[13px] leading-relaxed">
                  Every dashboard tab below is a real feature — not a placeholder. The icons match the sidebar exactly
                  so you can flip between this reference and the live UI without context-switching.
                </p>
              </div>
            </div>
          </Card>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <FeatureCard
              icon={<LayoutDashboard className="size-4" />}
              title="Dashboard"
              body="Your landing page: a welcome header, four stat cards (records / collections / files / API keys), a 7-day activity area chart, recent records list, and a quick-jump launcher. Use it as the daily entry point — it surfaces what changed since you last visited and gets you into the database or storage tab in one click."
            />
            <FeatureCard
              icon={<Database className="size-4" />}
              title="Database"
              body="A spreadsheet-style IDE for your key-value data. Browse every record in the active collection, expand JSON cells, edit values inline, create new keys with auto-typing (string / number / boolean / JSON), and delete with a confirmation. Auto-refreshes in real time when other clients (the CLI, the API, a share-token widget) mutate a key — the row updates without a reload."
            />
            <FeatureCard
              icon={<FolderTree className="size-4" />}
              title="Tables"
              body="Group keys into named tables (default, cache, metrics, …). Create and delete whole tables in one action — deleting a table also wipes every record inside it and mirrors the deletion to Telegram. Use tables to keep unrelated data (config vs. analytics vs. user state) cleanly separated without a second account. (API paths keep the /v1/collections naming for compatibility.)"
            />
            <FeatureCard
              icon={<HardDrive className="size-4" />}
              title="Cloud Storage"
              body="A drag-and-drop file manager backed by Telegram. Upload any extension (exe, pdf, png, mp4, zip — anything) up to the effective limit (50 MB cloud Bot API, or 2 GB with a self-hosted local Bot API server). Each file gets a permanent /f/<fileId> proxy URL plus a signed 55-minute download token. Toggle public/private per file; track download counts."
            />
            <FeatureCard
              icon={<KeyRound className="size-4" />}
              title="API Keys"
              body="Mint, name, and revoke multiple kv_live_… API keys per account. Each key is shown exactly once at creation — copy it before closing the dialog. Use named keys to segregate access (e.g. one for production, one for staging, one for the CLI on your laptop); revoke any of them instantly without touching the others. Keys are stored as salted hashes; the plaintext is never retrievable after creation."
            />
            <FeatureCard
              icon={<Share2 className="size-4" />}
              title="Public Share (V3)"
              body="Scoped, revocable public tokens — rebuilt in V3: stored as SHA-256 hashes (the plaintext is shown exactly once), resolved through an O(1) hash index with cold-instance recovery, and usable beyond one key — scope a token to a single key, a whole table (?key=) or the whole account (?collection=&key=). Granular permissions (read/write/update/delete/upload/download/manageCollections/full), TTL, per-IP rate limit, IP allowlist, rename, edit, revoke/reactivate, regenerate (old string dies instantly) and per-instance usage stats — all from the Share Tokens dashboard section."
            />
            <FeatureCard
              icon={<Timer className="size-4" />}
              title="Key TTL + Auto-Expiry"
              body="Set ttlMinutes on any write (/v1/set, bulk, bot /ttl) and the key disappears on schedule: expired keys read as missing immediately (lazy expiry) and POST /api/v1/maintenance/sweep (or the bot's /sweep) reclaims their storage with tombstoned deletes."
            />
            <FeatureCard
              icon={<HistoryIcon className="size-4" />}
              title="Version History + Restore"
              body="Every value change pushes the previous value onto a capped (10-deep) per-key ring in the __history__ system table. GET /api/v1/history?collection=&key= lists versions; POST /api/v1/history restores any of them as a durable write (the restore itself is versioned). Bot: /history and /restore."
            />
            <FeatureCard
              icon={<Search className="size-4" />}
              title="Tags + Advanced Search"
              body="Tag keys on write (tags: ['prod','cache']) and query them: GET /api/v1/search?q=needle&tag=prod&collection=metrics matches key names, JSON value contents and tags, reporting which side matched. Bot: /search text or /search #tag."
            />
            <FeatureCard
              icon={<Layers className="size-4" />}
              title="Bulk Operations"
              body="POST /api/v1/bulk batches up to 1000 mixed set/del ops behind ONE durability gate — per-op errors are reported without failing the batch. Perfect for seeding, migrations and re-shaping data with a single round trip."
            />
            <FeatureCard
              icon={<Archive className="size-4" />}
              title="Database Backups"
              body="POST /api/v1/backups snapshots your entire account as one gzipped Telegram document (registered in __backups__, newest 10 kept, older documents quietly deleted). List them, then restore merge-style or replace-mode (deletes keys absent from the snapshot). The Telegram bot does the same with /backup, /backups and /restorebackup."
            />
            <FeatureCard
              icon={<WebhookIcon className="size-4" />}
              title="Webhooks / Triggers"
              body="POST /api/v1/webhooks registers HTTP callbacks for record.set, record.delete, file.upload, token.use, token.revoke, backup.create/restore events. Every delivery is HMAC-SHA256-signed (x-onyx-signature), retried twice with backoff, and logged per-attempt in a capped delivery log you can inspect from the Webhooks dashboard section. Test-fire any hook with one click."
            />
            <FeatureCard
              icon={<Table2 className="size-4" />}
              title="Auto-Generated REST (Tables)"
              body="Tables are real database surfaces now: POST /api/v1/tables creates a table with an optional schema (typed columns, unique + nullability constraints, JSONB-style json columns, defaults). The rows endpoint GET /api/v1/tables/:name/rows supports filtering (eq, neq, gt, gte, lt, lte, like, in, exists), sorting, limit/offset pagination and column projection — plus insert (single or bulk), PATCH/PUT updates and DELETE by row or by filter. Every row is engine-scoped to your account: cross-account access is impossible at the storage layer (row-level security by construction)."
            />
            <FeatureCard
              icon={<Zap className="size-4" />}
              title="Auto-Generated GraphQL"
              body="POST /api/v1/graphql with { query, variables } — the schema is generated from your LIVE tables on every request: typed row types for schema-declared tables (JSONB columns map to a Json scalar), per-table queries, generic rows(table, filter, sort, limit, offset) plus mutations (insertRow, updateRow, deleteRow, createTable, dropTable). Depth and field-count limits keep expensive queries off the platform. GET /api/v1/graphql lists the currently generated queries and mutations."
            />
            <FeatureCard
              icon={<HardDrive className="size-4" />}
              title="Storage Buckets"
              body="Group files into buckets with per-bucket access policies: a private bucket makes every file in it non-public (403 without a signed link) even when the file row says public; a public bucket never overrides an explicitly private file. Create and manage buckets via /api/v1/buckets (create, list, flip access, drop) and upload into one with the bucket form field — signed (presigned-style) download links still serve private-bucket files with expiry."
            />
            <FeatureCard
              icon={<TerminalSquare className="size-4" />}
              title="API Playground"
              body="An interactive REST explorer: pick an endpoint (set / get / list / delete / files / share-tokens / whoami / stats / logs / …), fill in the parameters, hit Send, and inspect the raw JSON response. Auto-injects your current API key as the Bearer header. Great for prototyping calls before committing them to code, or for debugging why a particular request returns 404."
            />
            

            

            <FeatureCard
              icon={<BookOpen className="size-4" />}
              title="Docs"
              body="This tab. A comprehensive, in-app reference covering the architecture, every key and token type, every dashboard feature, the full REST API surface, the CLI, the realtime model, and the Telegram durability story. Use it as a quick lookup while you code — copy buttons on every code block and multi-language examples. The 'Single page' tab combines every section into one document — the same content served at /llms.txt."
            />
            <FeatureCard
              icon={<ScrollText className="size-4" />}
              title="Logs"
              body="An append-only audit trail of every API event on your account: set, delete, login, apikey.create, share.create, file upload, export, and more. Each entry includes the action, the key/collection touched, the source (dashboard / cli / api / share), and a timestamp. Filter by action type, paginate through history. Every log entry is also mirrored into your Telegram chat as a structured message."
            />
            <FeatureCard
              icon={<BarChart3 className="size-4" />}
              title="Analytics"
              body="Aggregate charts over your account activity: requests per day, top actions, top keys, share-token usage, file-download counts. Useful for spotting usage patterns (e.g. a share token that suddenly spiked traffic, or a key that&apos;s being read far more than written). All data is derived from the same logs table the Logs tab shows — just rolled up."
            />
            <FeatureCard
              icon={<Settings className="size-4" />}
              title="Settings"
              body="Account + storage configuration. View your userId, plan, and API-key counts. Configure your own Telegram bot (Bot Token + Chat ID) to route new KV mirrors and file uploads to your private chat instead of the shared server-side bot. Optionally set a local Bot API server URL to unlock 2 GB file uploads/downloads (vs. the cloud Bot API&apos;s 50 MB upload / 20 MB download cap). Ping the bot to verify the config."
            />
          </div>
        </TabsContent>

        {/* ───────────────────────── Unified API (flat /api/*) ───────────────────────── */}
        <TabsContent value="unified" className="space-y-5">
          <Card className="p-5 bg-card border-border">
            <div className="flex items-center gap-2.5 mb-3">
              <Globe className="size-4 text-primary" />
              <h3 className="font-semibold text-[15px]">The flat <code className="font-mono">/api/*</code> surface — one namespace, two credentials</h3>
            </div>
            <p className="text-[13.5px] text-muted-foreground leading-relaxed">
              Every OnyxBase feature lives directly under <code className="font-mono">/api/</code> — no
              <code className="font-mono"> /api/fusion/</code> nesting. The SAME Bearer header accepts your API key
              <em> or</em> a share token on every endpoint; read-only tokens can never write. Response envelope:
              <code className="font-mono"> {'{ success, data, meta: { requestId } }'}</code>. This table is generated
              from the same registry as <code className="font-mono">/llms.txt</code>, <code className="font-mono">/llms-full.txt</code> and
              <code className="font-mono"> /openapi.json</code> — it cannot drift.
            </p>
            <div className="mt-4">
              <MultiLangCode samples={[
                {
                  lang: 'bash',
                  label: 'curl',
                  code: `# Create a space
curl -X POST ${apiBase}/api/spaces \
  -H "Authorization: Bearer ${keyForCode}" \
  -H "Content-Type: application/json" \
  -d '{"name":"my-app"}'

# Store data (any JSON, TTL, tags)
curl -X POST ${apiBase}/api/keys \
  -H "Authorization: Bearer ${keyForCode}" \
  -H "Content-Type: application/json" \
  -d '{"collection":"my-app__users","key":"user_42","value":{"name":"Alex"},"tags":["prod"]}'

# Read it back
curl "${apiBase}/api/keys/user_42?collection=my-app__users" \
  -H "Authorization: Bearer ${keyForCode}"

# Atomic counter
curl -X POST ${apiBase}/api/atomic \
  -H "Authorization: Bearer ${keyForCode}" \
  -H "Content-Type: application/json" \
  -d '{"op":"incr","collection":"my-app","key":"views"}'

# Mint a read-only share token for a friend/agent
curl -X POST ${apiBase}/api/tokens \
  -H "Authorization: Bearer ${keyForCode}" \
  -H "Content-Type: application/json" \
  -d '{"scope":"collection","collection":"my-app__users","mode":"read"}'`,
                },
                {
                  lang: 'javascript',
                  label: 'JavaScript SDK',
                  code: `import { OnyxBase } from './sdks/onyxbase.mjs'

const onyx = new OnyxBase({ apiKey: process.env.ONYX_KEY, baseUrl: '${apiBase}' })

await onyx.spaces.create({ name: 'my-app' })
await onyx.keys.set('user_42', { name: 'Alex' }, { collection: 'my-app__users' })
const { data } = await onyx.keys.get('user_42', { collection: 'my-app__users' })
await onyx.atomic.incr('views', { collection: 'my-app' })

// realtime
const stop = onyx.events((change) => console.log('changed:', change))
// …later: stop()`,
                },
                {
                  lang: 'python',
                  label: 'Python SDK',
                  code: `from onyxbase import OnyxBase

onyx = OnyxBase(api_key=os.environ["ONYX_KEY"], base_url="${apiBase}")
onyx.spaces_create(name="my-app")
onyx.keys_set("user_42", {"name": "Alex"}, collection="my-app__users")
print(onyx.keys_get("user_42", collection="my-app__users")["data"]["value"])
onyx.atomic_incr("views", collection="my-app")`,
                },
              ]} />
            </div>
            <UnifiedApiTable />
            <p className="mt-3 text-[12px] text-zinc-500">
              Plus, in the same flat namespace: <code className="font-mono">/api/ai/v1/*</code> (OpenAI-compatible
              chat + <code className="font-mono">/api/ai/v1/images/generations</code>),{' '}
              <code className="font-mono">/api/recall/*</code> (knowledge base) and the Fusion tools under{' '}
              <code className="font-mono">/api/fusion/*</code> (see the Fusion API tab). Docs:{' '}
              <a className="underline" href="/llms.txt" target="_blank">/llms.txt</a> ·{' '}
              <a className="underline" href="/llms-full.txt" target="_blank">/llms-full.txt</a> ·{' '}
              <a className="underline" href="/openapi.json" target="_blank">/openapi.json</a> ·{' '}
              <a className="underline" href="/docs" target="_blank">/docs</a>.
            </p>
          </Card>
        </TabsContent>

        {/* ───────────────────────── REST API ───────────────────────── */}
        <TabsContent value="api" className="space-y-5">
          <Card className="p-5 bg-card border-border">
            <div className="flex items-center gap-2.5 mb-3">
              <Server className="size-4 text-primary" />
              <h3 className="font-semibold text-[15px]">The <code className="font-mono">/v1/*</code> surface</h3>
            </div>
            <p className="text-[13.5px] text-muted-foreground leading-relaxed">
              Every <code className="font-mono">/v1/*</code> route (and every <code className="font-mono">/api/dashboard/*</code>{' '}
              route) requires the Bearer header — except signup, public share, public file download, and health. The same
              key works for the CLI, the dashboard, and any HTTP client.
            </p>
            <div className="mt-3">
              <CodeBlock lang="http" code={`# Auth header pattern (every protected route):
Authorization: Bearer ${keyForCode}

# Your account:
#   userId: ${userId || 'usr_xxxxx'}
#   apiKey: ${maskedKey}`} />
            </div>
          </Card>

          {/* Quick start in any language */}
          <Card className="p-5 bg-card border-border">
            <div className="flex items-center gap-2.5 mb-3">
              <Globe className="size-4 text-primary" />
              <h3 className="font-semibold text-[15px]">Quick start in any language</h3>
            </div>
            <p className="text-[13.5px] text-muted-foreground leading-relaxed mb-4">
              The three core operations below — set, get, upload — cover ~90% of what you&apos;ll
              do. Each sample uses <code className="font-mono text-primary">https://onyx.example.com</code> and{' '}
              <code className="font-mono text-primary">kv_live_YOUR_API_KEY</code> as literal placeholders so you can copy,
              swap, and run. Pick your language and copy the snippet.
            </p>

            <div className="space-y-6">
              {/* 1. Set a value */}
              <div>
                <h4 className="text-[13px] font-semibold uppercase tracking-wider text-muted-foreground/70 mb-2">1 · Set a value — <code className="font-mono normal-case">POST /v1/set</code></h4>
                <MultiLangCode samples={[
                  { lang: 'bash', label: 'curl', code: `curl -X POST https://onyx.example.com/v1/set \\
  -H "Authorization: Bearer kv_live_YOUR_API_KEY" \\
  -H "Content-Type: application/json" \\
  -d '{"key":"greeting","value":"hello world"}'` },
                  { lang: 'javascript', label: 'Node', code: `const r = await fetch("https://onyx.example.com/v1/set", {
  method: "POST",
  headers: {
    Authorization: "Bearer kv_live_YOUR_API_KEY",
    "Content-Type": "application/json",
  },
  body: JSON.stringify({ key: "greeting", value: "hello world" }),
});
console.log(await r.json());` },
                  { lang: 'python', label: 'Python', code: `import requests
r = requests.post(
    "https://onyx.example.com/v1/set",
    headers={"Authorization": "Bearer kv_live_YOUR_API_KEY"},
    json={"key": "greeting", "value": "hello world"},
)
print(r.json())` },
                  { lang: 'go', label: 'Go', code: `package main

import ("bytes"; "fmt"; "net/http")

func main() {
    body := []byte("{\"key\":\"greeting\",\"value\":\"hello world\"}")
    req, _ := http.NewRequest("POST", "https://onyx.example.com/v1/set", bytes.NewReader(body))
    req.Header.Set("Authorization", "Bearer kv_live_YOUR_API_KEY")
    req.Header.Set("Content-Type", "application/json")
    r, _ := http.DefaultClient.Do(req)
    defer r.Body.Close()
    fmt.Println(r.Status)
}` },
                  { lang: 'rust', label: 'Rust', code: `use reqwest::blocking::Client;

fn main() -> reqwest::Result<()> {
    let c = Client::new();
    let r = c.post("https://onyx.example.com/v1/set")
        .bearer_auth("kv_live_YOUR_API_KEY")
        .json(&serde_json::json!({"key":"greeting","value":"hello world"}))
        .send()?;
    println!("{}", r.status());
    Ok(())
}` },
                  { lang: 'php', label: 'PHP', code: `<?php
$ch = curl_init("https://onyx.example.com/v1/set");
curl_setopt_array($ch, [
    CURLOPT_POST => true,
    CURLOPT_RETURNTRANSFER => true,
    CURLOPT_HTTPHEADER => [
        "Authorization: Bearer kv_live_YOUR_API_KEY",
        "Content-Type: application/json",
    ],
    CURLOPT_POSTFIELDS => json_encode(["key" => "greeting", "value" => "hello world"]),
]);
echo curl_exec($ch), "\\n";` },
                ]} />
              </div>

              {/* 2. Get a value */}
              <div>
                <h4 className="text-[13px] font-semibold uppercase tracking-wider text-muted-foreground/70 mb-2">2 · Get a value — <code className="font-mono normal-case">GET /v1/get/:key</code></h4>
                <MultiLangCode samples={[
                  { lang: 'bash', label: 'curl', code: `curl -H "Authorization: Bearer kv_live_YOUR_API_KEY" \\
  https://onyx.example.com/v1/get/greeting` },
                  { lang: 'javascript', label: 'Node', code: `const r = await fetch("https://onyx.example.com/v1/get/greeting", {
  headers: { Authorization: "Bearer kv_live_YOUR_API_KEY" },
});
console.log(await r.json());` },
                  { lang: 'python', label: 'Python', code: `import requests
r = requests.get(
    "https://onyx.example.com/v1/get/greeting",
    headers={"Authorization": "Bearer kv_live_YOUR_API_KEY"},
)
print(r.json())` },
                  { lang: 'go', label: 'Go', code: `package main

import ("fmt"; "io"; "net/http")

func main() {
    req, _ := http.NewRequest("GET", "https://onyx.example.com/v1/get/greeting", nil)
    req.Header.Set("Authorization", "Bearer kv_live_YOUR_API_KEY")
    r, _ := http.DefaultClient.Do(req)
    defer r.Body.Close()
    b, _ := io.ReadAll(r.Body)
    fmt.Println(string(b))
}` },
                  { lang: 'rust', label: 'Rust', code: `use reqwest::blocking::Client;

fn main() -> reqwest::Result<()> {
    let r = Client::new()
        .get("https://onyx.example.com/v1/get/greeting")
        .bearer_auth("kv_live_YOUR_API_KEY")
        .send()?;
    println!("{}", r.text()?);
    Ok(())
}` },
                  { lang: 'php', label: 'PHP', code: `<?php
$ch = curl_init("https://onyx.example.com/v1/get/greeting");
curl_setopt_array($ch, [
    CURLOPT_RETURNTRANSFER => true,
    CURLOPT_HTTPHEADER => ["Authorization: Bearer kv_live_YOUR_API_KEY"],
]);
echo curl_exec($ch), "\\n";` },
                ]} />
              </div>

              {/* 3. Upload a file */}
              <div>
                <h4 className="text-[13px] font-semibold uppercase tracking-wider text-muted-foreground/70 mb-2">3 · Upload a file — <code className="font-mono normal-case">POST /v1/files</code></h4>
                <MultiLangCode samples={[
                  { lang: 'bash', label: 'curl', code: `curl -X POST https://onyx.example.com/v1/files \\
  -H "Authorization: Bearer kv_live_YOUR_API_KEY" \\
  -F "file=@./report.pdf" \\
  -F "label=Q3 report"` },
                  { lang: 'javascript', label: 'Node', code: `const fd = new FormData();
fd.append("file", new Blob([await fs.readFile("./report.pdf")]), "report.pdf");
fd.append("label", "Q3 report");
const r = await fetch("https://onyx.example.com/v1/files", {
  method: "POST",
  headers: { Authorization: "Bearer kv_live_YOUR_API_KEY" },
  body: fd,
});
console.log(await r.json());` },
                  { lang: 'python', label: 'Python', code: `import requests
with open("report.pdf", "rb") as f:
    r = requests.post(
        "https://onyx.example.com/v1/files",
        headers={"Authorization": "Bearer kv_live_YOUR_API_KEY"},
        files={"file": ("report.pdf", f)},
        data={"label": "Q3 report"},
    )
print(r.json())` },
                  { lang: 'go', label: 'Go', code: `package main

import ("bytes"; "fmt"; "io"; "mime/multipart"; "net/http"; "os")

func main() {
    f, _ := os.Open("report.pdf")
    defer f.Close()
    var buf bytes.Buffer
    w := multipart.NewWriter(&buf)
    fw, _ := w.CreateFormFile("file", "report.pdf")
    io.Copy(fw, f)
    w.WriteField("label", "Q3 report")
    w.Close()
    req, _ := http.NewRequest("POST", "https://onyx.example.com/v1/files", &buf)
    req.Header.Set("Authorization", "Bearer kv_live_YOUR_API_KEY")
    req.Header.Set("Content-Type", w.FormDataContentType())
    r, _ := http.DefaultClient.Do(req)
    defer r.Body.Close()
    fmt.Println(r.Status)
}` },
                  { lang: 'rust', label: 'Rust', code: `use reqwest::blocking::{Client, multipart};

fn main() -> reqwest::Result<()> {
    let form = multipart::Form::new()
        .file("file", "./report.pdf")?
        .text("label", "Q3 report");
    let r = Client::new()
        .post("https://onyx.example.com/v1/files")
        .bearer_auth("kv_live_YOUR_API_KEY")
        .multipart(form)
        .send()?;
    println!("{}", r.status());
    Ok(())
}` },
                  { lang: 'php', label: 'PHP', code: `<?php
$ch = curl_init("https://onyx.example.com/v1/files");
curl_setopt_array($ch, [
    CURLOPT_POST => true,
    CURLOPT_RETURNTRANSFER => true,
    CURLOPT_HTTPHEADER => ["Authorization: Bearer kv_live_YOUR_API_KEY"],
    CURLOPT_POSTFIELDS => [
        "file" => new CURLFile("report.pdf"),
        "label" => "Q3 report",
    ],
]);
echo curl_exec($ch), "\\n";` },
                ]} />
              </div>
            </div>
          </Card>

          {/* Key-value endpoints */}
          <div className="space-y-3">
            <h4 className="text-[13px] font-semibold uppercase tracking-wider text-muted-foreground/70">Key-value</h4>
            <EndpointCard method="POST" path="/v1/set" title="Set / upsert a value" auth="required" description="Body: { key, value, collection? }. Values are auto-typed (string / number / boolean / JSON).">
              <CodeBlock lang="bash" code={`curl -X POST ${apiBase}/v1/set \\
  -H "Authorization: Bearer ${keyForCode}" \\
  -H "Content-Type: application/json" \\
  -d '{"key":"coins","value":500,"collection":"default"}'`} />
            </EndpointCard>
            <EndpointCard method="GET" path="/v1/get/:key?collection=default" title="Read a value" auth="required" description="Returns { ok, key, value, type, collection, updatedAt }. 404 when the key doesn't exist." />
            <EndpointCard method="DELETE" path="/v1/delete/:key?collection=default" title="Delete a value" auth="required" description="Removes the key + its Telegram mirror message. 404 when the key doesn't exist." />
            <EndpointCard method="GET" path="/v1/list?collection=default" title="List keys" auth="required" description="Returns { ok, keys: string[], count, collection }. Use /v1/export if you need the values too." />
            <EndpointCard method="GET" path="/v1/export?collection=default" title="Export as JSON" auth="required" description="Returns { ok, data: { key: value, … } }. Non-default collections are prefixed with the collection name + a dot." />
          </div>

          {/* Files endpoints */}
          <div className="space-y-3">
            <h4 className="text-[13px] font-semibold uppercase tracking-wider text-muted-foreground/70">Files</h4>
            <EndpointCard method="POST" path="/v1/files" title="Upload a file" auth="required" description="multipart/form-data: file (required), label (optional), public (optional, 'true'|'false', default true). Returns the file metadata with a permanent /f/<fileId> URL.">
              <CodeBlock lang="bash" code={`curl -X POST "${apiBase}/v1/files" \\
  -H "Authorization: Bearer ${keyForCode}" \\
  -F "file=@./report.pdf" \\
  -F "label=Q3 report"`} />
            </EndpointCard>
            <EndpointCard method="GET" path="/v1/files" title="List files" auth="required" description="Returns every file you own with its permanent link, size, label, public flag, and download count. Also returns the effective maxFileUploadBytes (50 MB cloud / 2 GB local)." />
            <EndpointCard method="GET" path="/v1/files/:id" title="File metadata" auth="required" description="Single file's metadata. Use /v1/files/:id/link to mint a download URL." />
            <EndpointCard method="POST" path="/v1/files/:id/link" title="Mint a download link" auth="required" description="Mints a signed 55-minute download token. Returns { url, proxyUrl, expiresAt, expiresInSec, revocable }. Add ?force=1 to bypass the 55-min server cache." />
            <EndpointCard method="POST" path="/v1/files/:id/revoke" title="Revoke the cached link" auth="required" description="Drops the cached Telegram getFile URL on our side. The next /link call pulls a brand-new URL. (Telegram's own URL remains valid until its natural ~1-hour expiry.)" />
            <EndpointCard method="DELETE" path="/v1/files/:id" title="Permanently delete a file" auth="required" description="Deletes the file record AND the underlying Telegram document message. Cannot be undone." />
            <EndpointCard method="GET" path="/f/:fileId?t=…&e=…" title="Public download proxy" auth="none (signature is the credential)" description="Streams the file bytes from Telegram through your server's origin. Works for both public and private files when the signature is valid. Add ?inline=1 to render in-browser instead of forcing a download." />
          </div>

          {/* Collections endpoints */}
          <div className="space-y-3">
            <h4 className="text-[13px] font-semibold uppercase tracking-wider text-muted-foreground/70">Collections</h4>
            <EndpointCard method="GET" path="/v1/collections" title="List collections" auth="required" description="Returns every collection with its record count." />
            <EndpointCard method="GET" path="/v1/collections/:name" title="Table detail" auth="required" description="Returns metadata for one table." />
          </div>

          {/* API key management endpoints */}
          <div className="space-y-3">
            <h4 className="text-[13px] font-semibold uppercase tracking-wider text-muted-foreground/70">API keys (dashboard)</h4>
            <Card className="p-4 bg-card border-border">
              <p className="text-[13px] text-muted-foreground leading-relaxed">
                Mint, list, update, and revoke <code className="font-mono text-primary">kv_live_…</code> keys. Every key
                carries five optional restriction fields — <code className="font-mono">scopes</code>,{' '}
                <code className="font-mono">expiresAt</code>, <code className="font-mono">collectionAllowList</code>,{' '}
                <code className="font-mono">rateLimitPerMin</code>,{' '}
                <code className="font-mono">rateLimitMbPerDay</code>. Empty / null = unrestricted (the default, and the
                behavior of every key minted before this feature shipped). See the{' '}
                <strong>Keys &amp; Tokens</strong> tab for the full restriction reference + authorize() error table.
              </p>
            </Card>
            <EndpointCard method="GET" path="/api/dashboard/api-keys" title="List your API keys" auth="required" description="Returns every key on the account with id, name, createdAt, lastUsedAt, revoked, scopes, expiresAt, collectionAllowList, rateLimitPerMin, rateLimitMbPerDay. The full key string is not returned." />
            <EndpointCard method="POST" path="/api/dashboard/api-keys" title="Mint a new API key" auth="required" description={'Body: { name, scopes?, expiresAt?, collectionAllowList?, rateLimitPerMin?, rateLimitMbPerDay? }. Returns { apiKey } with the full key — shown exactly once.'}>
              <CodeBlock lang="bash" code={`# Least-privilege widget key: read+write, 100 req/min, 50 MB/day, end-of-2026 expiry.
curl -X POST ${apiBase}/api/dashboard/api-keys \\
  -H "Authorization: Bearer ${keyForCode}" \\
  -H "Content-Type: application/json" \\
  -d '{"name":"widget","scopes":["read","write"],"rateLimitPerMin":100,"rateLimitMbPerDay":50,"expiresAt":"2026-12-31T23:59:59.000Z"}'`} />
            </EndpointCard>
            <EndpointCard method="PATCH" path="/api/dashboard/api-keys/:id" title="Update an API key's restrictions" auth="required" description={'Body: any subset of { scopes, expiresAt, collectionAllowList, rateLimitPerMin, rateLimitMbPerDay }. Omitted fields are left unchanged; pass null to clear a field. Returns the updated { apiKey }.'}>
              <CodeBlock lang="bash" code={`# Tighten an existing key: drop to read-only and scope to one collection.
curl -X PATCH ${apiBase}/api/dashboard/api-keys/abc123 \\
  -H "Authorization: Bearer ${keyForCode}" \\
  -H "Content-Type: application/json" \\
  -d '{"scopes":["read"],"collectionAllowList":["visits"]}'`} />
            </EndpointCard>
            <EndpointCard method="DELETE" path="/api/dashboard/api-keys/:id" title="Revoke an API key" auth="required" description="Instant kill switch. The key stops authenticating on the very next request. The full plaintext is never recoverable; create a new key to replace it." />
          </div>

          {/* Advanced endpoints under /api/v1/* */}
          <div className="space-y-3">
            <h4 className="text-[13px] font-semibold uppercase tracking-wider text-muted-foreground/70">
              Advanced — <code className="font-mono">/api/v1/*</code>
            </h4>
            <Card className="p-4 bg-card border-border">
              <p className="text-[13px] text-muted-foreground leading-relaxed">
                A Supabase-style advanced surface lives under <code className="font-mono text-primary">/api/v1/*</code>{' '}
                (note the <code className="font-mono">/api</code> prefix, distinct from the basic{' '}
                <code className="font-mono">/v1/*</code> surface). All routes require the Bearer API key and are scoped to
                the authenticated user.
              </p>
            </Card>
            

            

            

            <EndpointCard method="POST" path="/api/v1/rpc/:name" title="Built-in RPC" auth="required" description="Built-in remote procedure calls: count_records, sum { key }, aggregate { collection, type: count|sum|avg|min|max }, search { query, collection?, limit? } (substring match on key + value), touch { key, value, collection? } (upsert + return). All user-scoped." />
            <EndpointCard method="POST" path="/api/v1/graphql" title="GraphQL endpoint" auth="required" description="A minimal hand-rolled GraphQL parser (no Apollo/graphql deps). Single endpoint; queries for records, collections, apiKeys, logs, me — all user-scoped via authenticate(). Args + variables supported on records(limit, collection) and logs(limit, action). Standard { data, errors } JSON response." />
          </div>

          {/* Share-token endpoints (recap) */}
          <div className="space-y-3">
            <h4 className="text-[13px] font-semibold uppercase tracking-wider text-muted-foreground/70">Share tokens</h4>
            <EndpointCard method="GET" path="/v1/share/:token" title="Public scoped read" auth="none (token in URL is the credential)" description="Reads the single (collection, key) pair the token is scoped to. Safe to call from any browser, any origin." />
            <EndpointCard method="POST" path="/v1/write/:token" title="Public scoped write" auth="none (token in URL is the credential)" description="Body: { op: 'set'|'incr'|'append', value?, amount? }. Mutates the scoped key. Honors allowedOps, maxValueLength, incrMin/incrMax, and the per-IP rate limit." />
            <EndpointCard method="POST" path="/api/dashboard/share-tokens" title="Create a share token" auth="required" description="Body: { collection?, key, mode: 'read'|'write'|'readwrite', label?, ttlMinutes?, rateLimitPerMin?, allowedOps?, maxValueLength?, incrMin?, incrMax? }. Returns the new token with readUrl + writeUrl." />
            <EndpointCard method="GET" path="/api/dashboard/share-tokens" title="List your share tokens" auth="required" description="Returns every non-revoked share token on your account with usage stats." />
            <EndpointCard method="DELETE" path="/api/dashboard/share-tokens/:id" title="Revoke a share token" auth="required" description="Instant kill switch. The public URL returns 404 on the next request. Cannot be undone." />
          </div>
        </TabsContent>

        {/* ───────────────────────── Fusion API (V8 Fusion tools) ───────────────────────── */}
        <TabsContent value="fusion" className="space-y-5">
          <Card className="p-5 bg-card border-border">
            <div className="flex items-center gap-2.5 mb-3">
              <Blocks className="size-4 text-primary" />
              <h3 className="font-semibold text-[15px]">The <code className="font-mono">/api/fusion/*</code> surface</h3>
            </div>
            <p className="text-[13.5px] text-muted-foreground leading-relaxed">
              Every V8 Fusion feature is a REST API on the same engine and the same Bearer auth. One platform, one
              storage system — no separate app. All bodies are JSON unless noted.
            </p>
            <div className="mt-4 overflow-x-auto scroll-slim">
              <table className="w-full text-[12.5px] border border-zinc-800 rounded-md overflow-hidden">
                <thead>
                  <tr className="bg-zinc-900/60 text-zinc-400">
                    <th className="text-left px-3 py-2 font-medium">Method</th>
                    <th className="text-left px-3 py-2 font-medium">Path</th>
                    <th className="text-left px-3 py-2 font-medium">Feature</th>
                    <th className="text-left px-3 py-2 font-medium">Purpose</th>
                  </tr>
                </thead>
                <tbody className="text-zinc-300">
                  {[
                    ['GET', '/api/fusion/inbox?source=&bucket=&q=', 'Inbox', 'One live view over every incoming file source'],
                    ['POST', '/api/fusion/fetch  {url,bucket?,label?}', 'Fetch', 'SSRF-guarded URL import into storage (GET=history)'],
                    ['POST', '/api/fusion/alchemy  {fileId,kind}', 'Alchemy', 'Transform: json-format · text-extract · checksum'],
                    ['POST·GET', '/api/fusion/sweep  {bucket?}', 'Sweep', 'SHA-256 duplicate detection (never auto-deletes)'],
                    ['GET·POST', '/api/fusion/inspector?fileId=', 'Inspector', 'Capped text read + JSON/CSV/XML/YAML validation'],
                    ['POST·GET·PUT', '/api/fusion/compress  {fileIds[]}', 'Compress', 'ZIP create / list / extract (bomb + traversal guards)'],
                    ['POST·GET', '/api/fusion/transfer  {fileIds[],toBucket,op}', 'Transfer', 'Move/copy files between buckets (metadata-only)'],
                    ['POST·GET·DEL', '/api/fusion/host  {fileId,path?}', 'Host', 'Static asset serving config (HTML refused)'],
                    ['GET·POST·PUT·DEL', '/api/fusion/chronicle  ?fileId=', 'Chronicle', 'File version chains: list / upload / restore / drop'],
                    ['POST·GET·PUT·DEL', '/api/fusion/share  {targetKind,targetId,mode}', 'Share', 'Share links: password · expiry · download caps'],
                    ['GET·POST·PUT·DEL·PATCH', '/api/fusion/recycle  ?id=', 'Recycle', 'Soft-delete bin: list / restore / purge / sweep'],
                    ['GET·POST', '/api/fusion/expiry  {fileId,ttlMinutes}', 'Expiry', 'Automatic expiration, read-time enforced'],
                    ['GET·POST', '/api/fusion/scout?q=&kinds=', 'Scout', 'Unified search: keys · files · snippets · knowledge'],
                    ['GET·POST', '/api/fusion/diff?collection=&a=&b=', 'Diff', 'Line + JSON diff of two keys / two snapshots'],
                    ['GET·POST', '/api/fusion/slice?collection=&key=', 'Slice', 'Partial key read/edit (text ranges · JSONPath); 409 on conflict'],
                    ['GET·POST·PUT·PATCH·DEL', '/api/fusion/snapshot  {collection}', 'Snapshot', 'Restorable collection snapshots (hash-verified)'],
                    ['GET·POST·PUT·DEL', '/api/fusion/paste  {content}', 'Paste', 'Snippets: create / list / read / update / delete'],
                    ['POST', '/api/fusion/clipboard  {fileId|collection+key|pasteId}', 'Clipboard', 'Copyable reference formats (links + curl)'],
                    ['GET·POST·PUT·DEL', '/api/fusion/vault  {name,value}', 'Vault', 'AES-256-GCM secrets; ?reveal= decrypts once (owner only)'],
                  ].map(([m, path, feat, purpose]) => (
                    <tr key={path} className="border-t border-zinc-800/60">
                      <td className="px-3 py-2 font-mono text-[11px] text-emerald-400 whitespace-nowrap">{m}</td>
                      <td className="px-3 py-2 font-mono text-[11.5px] text-zinc-200">{path}</td>
                      <td className="px-3 py-2 text-primary font-medium whitespace-nowrap">{feat}</td>
                      <td className="px-3 py-2 text-zinc-500">{purpose}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </Card>

          <Card className="p-5 bg-card border-border">
            <div className="flex items-center gap-2.5 mb-3">
              <Brain className="size-4 text-primary" />
              <h3 className="font-semibold text-[15px]">Knowledge Base — Recall</h3>
            </div>
            <p className="text-[13.5px] text-muted-foreground leading-relaxed">
              Build AI-searchable knowledge bases and connect external AI agents. Management lives under
              <code className="font-mono"> /api/fusion/recall/*</code>; the agent surface is
              <code className="font-mono"> /api/recall/*</code> (Bearer key or read-scoped share token).
            </p>
            <div className="mt-3">
              <CodeBlock lang="bash" code={`# Create a space
curl -X POST ${apiBase}/api/fusion/recall/spaces \
  -H "Authorization: Bearer ${keyForCode}" \
  -H "Content-Type: application/json" \
  -d '{"name":"Company Knowledge"}'

# Ingest a document (text | url | file)
curl -X POST ${apiBase}/api/fusion/recall/documents \
  -H "Authorization: Bearer ${keyForCode}" \
  -H "Content-Type: application/json" \
  -d '{"spaceId":"<id>","source":"text","filename":"notes.md","text":"Authentication uses HMAC tokens …"}'

# Search (management surface)
curl "${apiBase}/api/fusion/recall/search?space=<id>&q=how+does+auth+work" \
  -H "Authorization: Bearer ${keyForCode}"

# Agent retrieval surface — feed results to your own AI as context
curl -X POST ${apiBase}/api/recall/search \
  -H "Authorization: Bearer ${keyForCode}" \
  -H "Content-Type: application/json" \
  -d '{"space_id":"<id>","query":"How does auth work?","limit":5}'
# → { results: [{ document_id, filename, content, score, page, heading, chunk_id }] }`} />
            </div>
            <p className="mt-2 text-[12px] text-zinc-500">
              Results carry full citation metadata — filename, page (only when the source had pages — never fabricated),
              heading, score — enough for an AI to cite “notes.md, § Authentication”. Search modes: keyword (always,
              no AI dependency) and hybrid (keyword + local hashing embedding — no paid API).
            </p>
          </Card>
        </TabsContent>

        {/* ───────────────────────── AI Gateway API ───────────────────────── */}
        <TabsContent value="ai" className="space-y-5">
          <Card className="p-5 bg-card border-border">
            <div className="flex items-center gap-2.5 mb-3">
              <Sparkles className="size-4 text-primary" />
              <h3 className="font-semibold text-[15px]">The <code className="font-mono">/api/ai/v1/*</code> surface — OpenAI-compatible</h3>
            </div>
            <p className="text-[13.5px] text-muted-foreground leading-relaxed">
              A multi-provider AI gateway natively integrated: 24 fleet models, streaming, tools, health-aware routing
              and failover. Anonymous access works (upstreams are keyless + free); your account key is accepted for
              usage tracking; a present-but-invalid key is rejected 401.
            </p>
            <div className="mt-4 overflow-x-auto scroll-slim">
              <table className="w-full text-[12.5px] border border-zinc-800 rounded-md overflow-hidden">
                <thead>
                  <tr className="bg-zinc-900/60 text-zinc-400">
                    <th className="text-left px-3 py-2 font-medium">Method</th>
                    <th className="text-left px-3 py-2 font-medium">Path</th>
                    <th className="text-left px-3 py-2 font-medium">Purpose</th>
                  </tr>
                </thead>
                <tbody className="text-zinc-300">
                  {[
                    ['GET', '/api/ai/v1/models', 'Fleet listing with capabilities (+?all=true debug catalog)'],
                    ['POST', '/api/ai/v1/chat/completions', 'OpenAI-shaped completions: stream SSE, tools, sampling params'],
                    ['GET', '/api/ai/v1/providers', 'Provider directory with model counts + health'],
                    ['GET', '/api/ai/v1/status', 'Per-provider + per-model health snapshot'],
                  ].map(([m, path, purpose]) => (
                    <tr key={path} className="border-t border-zinc-800/60">
                      <td className="px-3 py-2 font-mono text-[11px] text-emerald-400">{m}</td>
                      <td className="px-3 py-2 font-mono text-[11.5px] text-zinc-200">{path}</td>
                      <td className="px-3 py-2 text-zinc-500">{purpose}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <div className="mt-3">
              <MultiLangCode samples={[
                {
                  lang: 'bash',
                  label: 'curl',
                  code: `curl -X POST ${apiBase}/api/ai/v1/chat/completions \
  -H "Content-Type: application/json" \
  -d '{"model":"onyx-astra","messages":[{"role":"user","content":"Hello"}]}'

# Streaming:
curl -N -X POST ${apiBase}/api/ai/v1/chat/completions \
  -H "Content-Type: application/json" \
  -d '{"model":"onyx-astra","stream":true,"messages":[{"role":"user","content":"count 1 to 5"}]}'`,
                },
                {
                  lang: 'python',
                  label: 'Python (OpenAI SDK)',
                  code: `from openai import OpenAI

client = OpenAI(base_url="${apiBase}/api/ai/v1", api_key="none")

r = client.chat.completions.create(
    model="onyx-astra",
    messages=[{"role": "user", "content": "Hello"}],
)
print(r.choices[0].message.content)

# Streaming:
stream = client.chat.completions.create(
    model="onyx-astra",
    messages=[{"role": "user", "content": "count 1 to 5"}],
    stream=True,
)
for chunk in stream:
    print(chunk.choices[0].delta.content or "", end="")`,
                },
                {
                  lang: 'javascript',
                  label: 'fetch',
                  code: `const r = await fetch("${apiBase}/api/ai/v1/chat/completions", {
  method: "POST",
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify({
    model: "onyx-astra",
    messages: [{ role: "user", content: "Hello" }],
  }),
});
const j = await r.json();
console.log(j.choices[0].message.content);`,
                },
              ]} />
            </div>
            <p className="mt-2 text-[12px] text-zinc-500">
              Upstream providers are third-party free community services, credited in the provider directory — never
              represented as Onyx infrastructure. Model availability reflects real health checks.
            </p>
          </Card>
        </TabsContent>

        {/* ───────────────────────── CLI ───────────────────────── */}
        <TabsContent value="cli" className="space-y-5">
          <Card className="p-5 bg-card border-border">
            <div className="flex items-center gap-2.5 mb-2">
              <Terminal className="size-4 text-primary" />
              <h3 className="font-semibold text-[15px]">The <code className="font-mono">onyx</code> CLI</h3>
            </div>
            <p className="text-[13.5px] text-muted-foreground leading-relaxed">
              A zero-dependency Node.js tool. Install it globally, point it at your server once, and use it from any
              terminal. Config is stored at <code className="font-mono text-primary">~/.onyx/config.json</code> with 0600
              permissions. <code className="font-mono text-primary">get</code> and{' '}
              <code className="font-mono text-primary">list</code> keep stdout clean for piping; type hints go to stderr.
            </p>
          </Card>

          <CodeBlock lang="bash" code={`# Install (zero npm dependencies)
npm i -g onyx-base

# One-time setup: point the CLI at this server
export ONYX_URL=${apiBase}

# Auth
onyx login --name "Ada" --email ada@example.com   # create account → returns kv_live_…
onyx login --key ${keyForCode}                      # connect an existing account
onyx whoami                                         # verify credentials + show user info
onyx logout                                         # clear ~/.onyx/config.json

# Key-value
onyx set greeting "hello world"                     # auto-typed (string)
onyx set coins 500                                  # auto-typed (number)
onyx set premium true                               # auto-typed (boolean)
onyx set user '{"name":"alice","age":30}'           # auto-typed (JSON)
onyx set counter 1 --collection metrics             # write to a non-default collection
onyx get greeting                                   # → "hello world"  (stdout, pipe-friendly)
onyx list                                           # keys only (stdout)
onyx list -v                                        # KEY/TYPE/COLLECTION table (stderr)
onyx delete coins                                   # remove a key
onyx export --output backup.json                    # dump the whole DB as JSON

# Files
onyx upload ./report.pdf --label "Q3 report"        # upload (50 MB cloud / 2 GB local)
onyx files                                          # list stored files
onyx download f_abc123 ./out.pdf                    # download by fileId
onyx file-link f_abc123                             # mint a fresh ~1h download link
onyx file-revoke f_abc123                           # drop the cached link
onyx file-delete f_abc123                           # permanently delete a file

# API keys (per-key scopes / expiry / allowlists / rate limits)
onyx api-keys                                                # list (with SCOPES / LIMITS / EXPIRES columns)
onyx api-keys create prod --scopes read,write --rate-limit-per-min 100 --expires-at 2026-12-31
onyx api-keys update <id> --scopes read --collections visits,logs
onyx api-keys revoke <id>                                     # revoke instantly`} />

          


          <Card className="p-4 bg-card border-border">
            <div className="flex items-center gap-2.5 mb-2">
              <Code2 className="size-4 text-primary" />
              <h4 className="font-semibold text-[14px]">Config file</h4>
            </div>
            <p className="text-[13px] text-muted-foreground mb-3">
              Stored at <code className="font-mono text-primary">~/.onyx/config.json</code> with 0600 permissions:
            </p>
            <CodeBlock lang="json" code={`{
  "server": "${apiBase || 'https://onyx.example.com'}",
  "apiKey": "${keyForCode}",
  "userId": "${userId || 'usr_xxxxx'}"
}`} />
          </Card>
        </TabsContent>

        {/* ───────────────────────── Realtime ───────────────────────── */}
        <TabsContent value="realtime" className="space-y-5">
          <Card className="p-5 bg-card border-border">
            <div className="flex items-center gap-2.5 mb-2">
              <Radio className="size-4 text-primary" />
              <h3 className="font-semibold text-[15px]">Socket.io realtime</h3>
            </div>
            <p className="text-[13.5px] text-muted-foreground leading-relaxed">
              The dashboard auto-updates without polling. A Socket.io mini-service (port 3003) fans{' '}
              <code className="font-mono text-primary">record:changed</code> events out to every connected browser
              whenever a key is set, deleted, or mutated via a share token. The Database tab&apos;s row updates in
              place; the Logs tab gets a new entry; the Dashboard stat cards refresh. No refresh button, no
              setInterval, no stale data.
            </p>
          </Card>

          <Card className="p-5 bg-card border-border">
            <h4 className="font-semibold text-[14px] mb-2">Connection model</h4>
            <p className="text-[13px] text-muted-foreground leading-relaxed mb-3">
              The browser opens one Socket.io connection to the realtime service (routed through the gateway as{' '}
              <code className="font-mono text-primary">io(&quot;/?XTransformPort=3003&quot;)</code>). The service
              subscribes to per-userId rooms; when an API write happens, the Next.js core emits an event that the
              realtime service broadcasts to everyone in that user&apos;s room. The connection auto-reconnects on drop;
              a small green dot in the sidebar shows live status.
            </p>
            <CodeBlock lang="javascript" code={`// The event payload looks like this:
{
  type: 'record:changed',
  owner: 'usr_xxxxx',
  collection: 'default',
  key: 'coins',
  value: 500,
  previous: 499,
  op: 'set',                  // 'set' | 'delete' | 'incr' | 'append'
  source: 'cli',              // 'dashboard' | 'cli' | 'api' | 'share'
  ts: 1735900000000
}`} />
          </Card>

          <Card className="p-4 bg-primary/5 border-primary/20">
            <div className="flex gap-3">
              <div className="size-9 rounded-md bg-primary/10 border border-primary/30 grid place-items-center shrink-0">
                <Zap className="size-4 text-primary" />
              </div>
              <div className="text-sm space-y-1.5">
                <p className="font-medium text-foreground">Why this matters</p>
                <p className="text-muted-foreground text-[13px] leading-relaxed">
                  Open the dashboard in two browser tabs, then run <code className="font-mono text-primary">onyx set coins 500</code>{' '}
                  in your terminal. Both tabs update within milliseconds — no polling, no manual refresh. This is what
                  makes the dashboard feel like a live database IDE instead of a static admin panel.
                </p>
              </div>
            </div>
          </Card>
        </TabsContent>

        {/* ───────────────────────── Telegram durability ───────────────────────── */}
        <TabsContent value="telegram" className="space-y-5">
          <Card className="p-5 bg-card border-border">
            <div className="flex items-center gap-2.5 mb-2">
              <LifeBuoy className="size-4 text-primary" />
              <h3 className="font-semibold text-[15px]">Telegram IS the durable substrate</h3>
            </div>
            <p className="text-[13.5px] text-foreground/90 leading-relaxed">
              Every mutation — set, delete, api-key create/revoke, collection create/delete, file upload, share token
              create/revoke, signup, login — is mirrored into your private Telegram chat as a structured message. That
              mirror is the durable backup. The in-memory store + JSON-on-disk cache are the fast read path; if they&apos;re
              wiped, the chat still has the full history and the platform can rebuild from it.
            </p>
          </Card>

          <div className="grid sm:grid-cols-2 gap-4">
            <Card className="p-5 bg-card border-border">
              <div className="flex items-center gap-2 mb-2">
                <BookOpen className="size-4 text-primary" />
                <h4 className="font-semibold text-[14px]">Mirroring model</h4>
              </div>
              <p className="text-[13px] text-muted-foreground leading-relaxed">
                Each KV record is a single message in the chat. Updates <em>edit</em> the message in place (so the chat
                doesn&apos;t grow unboundedly on every write); deletes remove the message. Identity mutations (signup,
                api-key create) update a <strong>pinned manifest message</strong> at the top of the chat — a small JSON
                document that ties your <code className="font-mono">userId</code> to your API key hashes and collection
                list.
              </p>
            </Card>
            <Card className="p-5 bg-card border-border">
              <div className="flex items-center gap-2 mb-2">
                <RefreshCw className="size-4 text-primary" />
                <h4 className="font-semibold text-[14px]">Self-healing rehydration</h4>
              </div>
              <p className="text-[13px] text-muted-foreground leading-relaxed">
                If the local store is wiped (disk crash, sandbox reset, accidental delete), the auth layer catches the
                cache-miss on your next request, fetches the pinned manifest from Telegram via{' '}
                <code className="font-mono">getChat</code>, rehydrates your user + API key records into the local store,
                and retries the original request — all transparently. Your <code className="font-mono">kv_live_…</code>{' '}
                key keeps working as if nothing happened.
              </p>
            </Card>
            <Card className="p-5 bg-card border-border">
              <div className="flex items-center gap-2 mb-2">
                <Server className="size-4 text-primary" />
                <h4 className="font-semibold text-[14px]">Per-account storage (V4)</h4>
              </div>
              <p className="text-[13px] text-muted-foreground leading-relaxed">
                Storage is split by account: a tiny pinned <strong>account index</strong> message maps your{' '}
                <code className="font-mono">userId</code> to a separate <strong>account manifest</strong> document that
                holds <em>only your</em> records, logs, files, and API keys. A write by one user re-uploads only that
                user&apos;s manifest — not the whole platform&apos;s data. Each account grows independently toward the
                50 MB cloud limit (2 GB with a local Bot API server), so one power user can never crowd out the others.
                The legacy single-file manifest is kept in the chat history as a backup; the admin panel&apos;s{' '}
                <strong>Storage</strong> tab shows the per-account status live.
              </p>
            </Card>
          </div>

          <Card className="p-5 bg-card border-border">
            <div className="flex items-center gap-2 mb-2">
              <Server className="size-4 text-primary" />
              <h4 className="font-semibold text-[14px]">Local Bot API server (2 GB files)</h4>
            </div>
            <p className="text-[13px] text-muted-foreground leading-relaxed mb-3">
              Telegram&apos;s cloud Bot API (<code className="font-mono">api.telegram.org</code>) caps uploads at 50 MB
              and <code className="font-mono">getFile</code> downloads at 20 MB. Running your own{' '}
              <a href="https://github.com/tdlib/telegram-bot-api" target="_blank" rel="noreferrer" className="text-primary hover:underline">local Bot API server</a>{' '}
              unlocks the full 2 GB envelope in both directions. Configure it in <strong>Settings → Storage backend →
              Local Bot API server URL</strong> (or via the <code className="font-mono">TELEGRAM_BOT_API_URL</code> env
              var for operator-wide defaults). Each FileRecord remembers which backend holds it, so downloads always
              resolve via the correct server — even if you change config later.
            </p>
            <div className="grid grid-cols-2 gap-3">
              <div className="rounded-md border border-border/40 bg-muted/20 p-3">
                <div className="text-[11px] font-mono uppercase tracking-wider text-muted-foreground/70 mb-1">Cloud Bot API</div>
                <div className="text-2xl font-semibold tracking-tight">50 MB</div>
                <div className="text-[11px] text-muted-foreground mt-0.5">upload · 20 MB download · default</div>
              </div>
              <div className="rounded-md border border-primary/30 bg-primary/10 p-3">
                <div className="text-[11px] font-mono uppercase tracking-wider text-primary/80 mb-1">Local Bot API</div>
                <div className="text-2xl font-semibold tracking-tight text-primary">2 GB</div>
                <div className="text-[11px] text-muted-foreground mt-0.5">both ways · optional · self-hosted</div>
              </div>
            </div>
          </Card>

          <Card className="p-4 bg-primary/5 border-primary/20">
            <div className="flex gap-3">
              <div className="size-9 rounded-md bg-primary/10 border border-primary/30 grid place-items-center shrink-0">
                <Download className="size-4 text-primary" />
              </div>
              <div className="text-sm space-y-1.5">
                <p className="font-medium text-foreground">Why &quot;unlimited & free&quot; is literally true</p>
                <p className="text-muted-foreground text-[13px] leading-relaxed">
                  No storage caps, no API-call quotas, no collection limits, no file-count limits, no &quot;contact sales&quot;
                  wall. The only cost is your own Telegram bot — talk to{' '}
                  <a href="https://t.me/BotFather" target="_blank" rel="noreferrer" className="text-primary hover:underline">@BotFather</a>,
                  it&apos;s free, takes 30 seconds, and you already have a Telegram account. Your data lives in{' '}
                  <strong>your</strong> Telegram chat; you can walk away with it at any time. Stop using Onyx Base
                  tomorrow and your full database is still sitting there, fully readable.
                </p>
              </div>
            </div>
          </Card>
        </TabsContent>

        {/* ───────────────────────── Roadmap ───────────────────────── */}
        <TabsContent value="roadmap" className="space-y-5">
          <Card className="p-5 bg-primary/5 border-primary/20">
            <div className="flex gap-3">
              <div className="size-9 rounded-md bg-primary/10 border border-primary/30 grid place-items-center shrink-0">
                <Rocket className="size-4 text-primary" />
              </div>
              <div className="text-sm space-y-1.5">
                <p className="font-medium text-foreground">25 more Telegram-powered data-storing features — ideas only</p>
                <p className="text-muted-foreground text-[13px] leading-relaxed">
                  Below are 25 features Onyx Base could grow into. Every one leans on a unique property of the Telegram
                  Bot API — chat-as-storage, message-edit, pinned messages, file attachments, channels, topic threads,
                  replies, inline keyboards, callback queries, <code className="font-mono">forwardMessage</code>,{' '}
                  <code className="font-mono">copyMessage</code>, <code className="font-mono">editMessageText</code>,{' '}
                  <code className="font-mono">setMyCommands</code>, Telegram Passport, message scheduling, polls, stickers,
                  and so on. They are grouped into five categories of five. Nothing here is implemented yet — these are
                  design notes for future work, not promises.
                </p>
              </div>
            </div>
          </Card>

          {/* Storage models */}
          <div className="space-y-3">
            <div className="flex items-center gap-2">
              <Database className="size-4 text-primary" />
              <h4 className="text-[13px] font-semibold uppercase tracking-wider text-muted-foreground/70">Storage models</h4>
            </div>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
              <FeatureCard icon={<Lightbulb className="size-4" />} title="Channel-as-collection" body="Each Telegram channel maps 1-to-1 to a KV collection; posting a message in the channel creates a record, deleting the message drops the key. Channels become first-class, externally-addressable namespaces." />
              <FeatureCard icon={<Lightbulb className="size-4" />} title="Topic-thread collections" body="In a supergroup with topics enabled, each topic thread is a sub-collection. One chat can host dozens of parallel collections, partitioned by topic_id, with per-topic ACLs inherited from the group." />
              <FeatureCard icon={<Lightbulb className="size-4" />} title="Message-thread transactions" body="Group a multi-key transaction as a reply thread: each reply is one mutated key, and the thread closes atomically when the parent message is edited to 'committed'. Rollback = deleting the thread." />
              <FeatureCard icon={<Lightbulb className="size-4" />} title="Pinned-message indexes" body="Maintain B-tree-like secondary indexes as pinned messages — one pinned JSON document per indexed column, re-pinned on every write. Lookups become O(1) chat reads instead of full scans." />
              <FeatureCard icon={<Lightbulb className="size-4" />} title="File-dedup via file_unique_id" body="Telegram assigns every uploaded file a globally-unique file_unique_id. Detect duplicate uploads by it and dedupe — store one Telegram document, reference-count the rest." />
            </div>
          </div>

          {/* Bot interactions */}
          <div className="space-y-3">
            <div className="flex items-center gap-2">
              <TerminalSquare className="size-4 text-primary" />
              <h4 className="text-[13px] font-semibold uppercase tracking-wider text-muted-foreground/70">Bot interactions</h4>
            </div>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
              <FeatureCard icon={<Lightbulb className="size-4" />} title="Telegram-native CRUD bot" body="Reply to a KV mirror message in the chat to update the corresponding record — the bot parses the reply and mutates the store. Edit a mirror message to overwrite, delete it to drop the key." />
              <FeatureCard icon={<Lightbulb className="size-4" />} title="Bot-command SQL REPL" body="setMyCommands registers /sql, /get, /set, /list. Run /sql SELECT * FROM tasks WHERE done=0 directly in the chat; the bot returns the result as a formatted message or CSV attachment." />
              <FeatureCard icon={<Lightbulb className="size-4" />} title="Inline-keyboard TTL controls" body="Every mirror message ships with inline buttons: '+1h', '+1d', 'revoke'. Tapping a button fires a callback_query that adjusts the record's TTL without an API call." />
              <FeatureCard icon={<Lightbulb className="size-4" />} title="Sticker-as-boolean toggle" body="React to a mirror message with a 👍 sticker to flip a boolean key true, 👎 to flip it false. The bot watches message_reactions and mutates the store in response." />
              <FeatureCard icon={<Lightbulb className="size-4" />} title="Webhook-from-reply" body="Reply 'retry' to a failed-write mirror message to replay the operation. Reply 'rollback' to undo. The reply chain becomes a per-record operations console." />
            </div>
          </div>

          {/* Replication & backup */}
          <div className="space-y-3">
            <div className="flex items-center gap-2">
              <RefreshCw className="size-4 text-primary" />
              <h4 className="text-[13px] font-semibold uppercase tracking-wider text-muted-foreground/70">Replication & backup</h4>
            </div>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
              <FeatureCard icon={<Lightbulb className="size-4" />} title="Cross-chat replication" body="Mirror the same record to N Telegram chats for multi-region redundancy. Reads fail over to the next chat on a 404; writes fan out and reconcile via the pinned manifest." />
              <FeatureCard icon={<Lightbulb className="size-4" />} title="Bot-2-bot hot backup" body="A second bot mirrors the first bot's chat via getUpdates + forwardMessage, giving a hot-standby that can take over instantly if the primary bot token is compromised or revoked." />
              <FeatureCard icon={<Lightbulb className="size-4" />} title="Message-edit diff log" body="Every KV edit's Telegram mirror keeps the previous value as a reply in the thread — free, append-only version history with no extra storage cost." />
              <FeatureCard icon={<Lightbulb className="size-4" />} title="Channel-topic partitions" body="Shard a hot collection across multiple topics in a channel for write throughput. The bot hashes the key → topic_id, so writes spread across topics instead of contending on one." />
              <FeatureCard icon={<Lightbulb className="size-4" />} title="Forwarded-message provenance" body="When a record is copied from another chat, store the original chat_id + message_id as provenance metadata — giving every value an audit trail back to its source." />
            </div>
          </div>

          {/* Developer experience */}
          <div className="space-y-3">
            <div className="flex items-center gap-2">
              <Code2 className="size-4 text-primary" />
              <h4 className="text-[13px] font-semibold uppercase tracking-wider text-muted-foreground/70">Developer experience</h4>
            </div>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
              <FeatureCard icon={<Lightbulb className="size-4" />} title="Telegram-login-widget sessions" body="Replace the email+password recovery flow with Telegram's login widget — sign in with one tap, no OTP, no password to forget. The bot's signed identity proof becomes the session." />
              <FeatureCard icon={<Lightbulb className="size-4" />} title="Chat-as-a-queue" body="Use a dedicated chat as a FIFO work queue: producers send messages, consumers poll via getUpdates with a long-poll offset. ack = deleteMessage, retry = edit + repost." />
              <FeatureCard icon={<Lightbulb className="size-4" />} title="Scheduled writes via message scheduling" body="Telegram's schedule_message becomes a delayed KV write — schedule a message 24h out, and the bot applies it as a set when it fires. Cron, but stored in Telegram." />
              <FeatureCard icon={<Lightbulb className="size-4" />} title="QR-code value replies" body="After every set, the bot replies with a QR code image of the value — scan-to-share on mobile without copy-paste. Optional per-collection toggle." />
              <FeatureCard icon={<Lightbulb className="size-4" />} title="Voice-note transcriptions" body="Upload a voice message; the bot transcribes it via Whisper and stores the text as the value. Audio + transcript both live in Telegram, retrievable as a paired album." />
            </div>
          </div>

          {/* Integrations */}
          <div className="space-y-3">
            <div className="flex items-center gap-2">
              <Globe className="size-4 text-primary" />
              <h4 className="text-[13px] font-semibold uppercase tracking-wider text-muted-foreground/70">Integrations</h4>
            </div>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
              <FeatureCard icon={<Lightbulb className="size-4" />} title="Telegram-passport-backed auth" body="Use Telegram Passport for KYC-verified accounts — the bot requests identity documents, the user approves via Telegram's native UI, and the verified status is mirrored to the manifest." />
              <FeatureCard icon={<Lightbulb className="size-4" />} title="Poll-backed aggregations" body="A Telegram poll mirrors a numeric KV counter; votes update it via getUpdates. Closing the poll freezes the counter, exporting the result as a snapshot matview." />
              <FeatureCard icon={<Lightbulb className="size-4" />} title="Album-as-document" body="Group multiple file uploads as a single logical document via Telegram's media-album feature. One record, N attachments, atomic download." />
              <FeatureCard icon={<Lightbulb className="size-4" />} title="Message-reply-graph for FKs" body="Model foreign-key relationships as reply chains — a child record's mirror message replies to its parent's. Cascading deletes = walk the reply tree with deleteMessage." />
              <FeatureCard icon={<Lightbulb className="size-4" />} title="Animated-avatar config reflection" body="Store user profile config (theme, avatar, status text) as KV; the bot's own avatar and bio reflect the live state, so the bot's profile is a live status board." />
            </div>
          </div>

          <Card className="p-4 bg-card border-border">
            <div className="flex gap-3">
              <div className="size-9 rounded-md bg-primary/10 border border-primary/20 grid place-items-center shrink-0">
                <Lightbulb className="size-4 text-primary" />
              </div>
              <div className="text-sm space-y-1.5">
                <p className="font-medium text-foreground">None of this is implemented yet</p>
                <p className="text-muted-foreground text-[13px] leading-relaxed">
                  These are design notes — the goal is to show how much further Telegram-as-a-database can go. Vote for
                  your favourites by opening an issue, or build one yourself on top of the existing{' '}
                  <code className="font-mono text-primary">/v1/*</code> surface.
                </p>
              </div>
            </div>
          </Card>
        </TabsContent>
      </Tabs>
    </div>
  )
}
