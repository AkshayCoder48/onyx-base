'use client'

import { useCallback, useMemo, useState, type ReactNode } from 'react'
import {
  ChevronDown,
  Copy,
  Loader2,
  Play,
  RotateCcw,
  Terminal,
  Trash2,
} from 'lucide-react'
import { useOnyxBase } from '@/lib/store'
import { Button } from '@/components/ui/button'
import { Textarea } from '@/components/ui/textarea'
import { PageHeader } from './shell'
import { maskKey } from './shared'
import { toast } from 'sonner'
import { cn } from '@/lib/utils'

/* ═══════════════════════════════════════════════════════════════════════════
   API EXPLORER — a real REST client against the deployed API surface.

   Everything the old playground did is preserved 1:1: the endpoint catalog
   (exact same set + param templates), session Bearer injection for
   `authType: 'session'` endpoints (public endpoints send NO auth header), the
   live same-origin fetch with response pretty-printing, and the cURL export.
   New chrome: grouped catalog rail, method select + editable path, custom
   header rows, JSON body with Format, response status/latency/headers viewer,
   and a 10-entry history with re-run.
   ═══════════════════════════════════════════════════════════════════════════ */

type Method = 'GET' | 'POST' | 'PUT' | 'DELETE'

interface EndpointDef {
  id: string
  method: Method
  path: string
  label: string
  desc?: string
  body?: string
  pathParams?: { name: string; placeholder: string }
  queryParams?: { name: string; default?: string }
  authType: 'session' | 'none'
}

interface Category {
  id: string
  label: string
  endpoints: EndpointDef[]
}

const CATEGORIES: Category[] = [
  {
    id: 'auth',
    label: 'Auth',
    endpoints: [
      {
        id: 'register',
        method: 'POST',
        path: '/api/auth/register',
        label: 'Create account',
        desc: 'Returns a kv_live_* API key. No auth required.',
        authType: 'none',
        body: '{\n  "name": "Ada",\n  "email": "ada@example.com",\n  "password": "secret123",\n  "source": "dashboard"\n}',
      },
      {
        id: 'login',
        method: 'POST',
        path: '/api/auth/login',
        label: 'Sign in (password)',
        desc: 'Email + password recovery — returns the user\'s API key.',
        authType: 'none',
        body: '{\n  "email": "ada@example.com",\n  "password": "secret123"\n}',
      },
      {
        id: 'recover',
        method: 'POST',
        path: '/api/auth/recover',
        label: 'Recover lost API key',
        desc: 'Email + password → returns the user\'s API key.',
        authType: 'none',
        body: '{\n  "email": "ada@example.com",\n  "password": "secret123"\n}',
      },
      {
        id: 'whoami',
        method: 'GET',
        path: '/api/auth/whoami',
        label: 'Who am I (session)',
        desc: 'Verify the session API key and show user info.',
        authType: 'session',
      },
    ],
  },
  {
    id: 'kv',
    label: 'Key-Value',
    endpoints: [
      {
        id: 'set',
        method: 'POST',
        path: '/v1/set',
        label: 'Set a key',
        desc: 'Upsert key/value (auto-typed: string/number/boolean/json).',
        authType: 'session',
        body: '{\n  "key": "coins",\n  "value": 500,\n  "collection": "default"\n}',
      },
      {
        id: 'get',
        method: 'GET',
        path: '/v1/get/{key}',
        label: 'Get a key',
        desc: 'Read one value (404 if missing).',
        authType: 'session',
        pathParams: { name: 'key', placeholder: 'coins' },
        queryParams: { name: 'collection', default: 'default' },
      },
      {
        id: 'delete',
        method: 'DELETE',
        path: '/v1/delete/{key}',
        label: 'Delete a key',
        desc: 'Remove key + delete its Telegram backup message.',
        authType: 'session',
        pathParams: { name: 'key', placeholder: 'coins' },
        queryParams: { name: 'collection', default: 'default' },
      },
      {
        id: 'list',
        method: 'GET',
        path: '/v1/list',
        label: 'List keys',
        desc: 'List all keys in a collection.',
        authType: 'session',
        queryParams: { name: 'collection', default: 'default' },
      },
      {
        id: 'export',
        method: 'GET',
        path: '/v1/export',
        label: 'Export database',
        desc: 'Dump {key: value} as JSON.',
        authType: 'session',
        queryParams: { name: 'collection', default: '' },
      },
    ],
  },
  {
    id: 'files',
    label: 'Files',
    endpoints: [
      {
        id: 'files-list',
        method: 'GET',
        path: '/v1/files',
        label: 'List files',
        desc: 'List all uploaded files.',
        authType: 'session',
      },
      {
        id: 'files-link',
        method: 'GET',
        path: '/v1/files/{id}/link',
        label: 'Get file link',
        desc: 'Returns the Telegram direct URL for a file.',
        authType: 'session',
        pathParams: { name: 'id', placeholder: 'file_xxx' },
      },
      {
        id: 'files-revoke',
        method: 'POST',
        path: '/v1/files/{id}/revoke',
        label: 'Revoke file URL',
        desc: 'Invalidates any cached download token for this file.',
        authType: 'session',
        pathParams: { name: 'id', placeholder: 'file_xxx' },
      },
      {
        id: 'files-delete',
        method: 'DELETE',
        path: '/v1/files/{id}',
        label: 'Delete file',
        desc: 'Permanently delete a file + its Telegram message.',
        authType: 'session',
        pathParams: { name: 'id', placeholder: 'file_xxx' },
      },
    ],
  },
  {
    id: 'collections',
    label: 'Collections',
    endpoints: [
      {
        id: 'collections-list',
        method: 'GET',
        path: '/v1/collections',
        label: 'List collections',
        desc: 'List all collections for the current user.',
        authType: 'session',
      },
      {
        id: 'collections-delete',
        method: 'DELETE',
        path: '/v1/collections/{name}',
        label: 'Delete collection',
        desc: 'Remove a collection + all its records.',
        authType: 'session',
        pathParams: { name: 'name', placeholder: 'my_collection' },
      },
    ],
  },
  {
    id: 'share',
    label: 'Share',
    endpoints: [
      {
        id: 'share-read',
        method: 'GET',
        path: '/v1/share/{token}',
        label: 'Public read',
        desc: 'Read one scoped key via a share token (no auth).',
        authType: 'none',
        pathParams: { name: 'token', placeholder: 'st_xxx' },
      },
      {
        id: 'share-write',
        method: 'POST',
        path: '/v1/write/{token}',
        label: 'Public write',
        desc: 'Write to one scoped key via a share token. op: set|incr|append.',
        authType: 'none',
        pathParams: { name: 'token', placeholder: 'st_xxx' },
        body: '{\n  "op": "incr",\n  "value": 1\n}',
      },
    ],
  },
  {
    id: 'telemetry',
    label: 'Telemetry',
    endpoints: [
      { id: 'v1-whoami', method: 'GET', path: '/v1/whoami', label: 'Whoami (v1)', desc: 'Verify API key + show counts.', authType: 'session' },
      { id: 'health', method: 'GET', path: '/v1/health', label: 'Health', desc: 'Service health check.', authType: 'session' },
      { id: 'stats', method: 'GET', path: '/v1/stats', label: 'Stats', desc: 'Usage statistics.', authType: 'session' },
      { id: 'logs', method: 'GET', path: '/v1/logs', label: 'Logs', desc: 'Recent activity logs.', authType: 'session' },
    ],
  },
  // Admin endpoints are intentionally excluded from the public playground.
  // They are accessible only via the /admin dashboard (separate app) with
  // the onyxbase_* bootstrap key.
]

const METHOD_BADGE: Record<Method, string> = {
  GET: 'border-emerald-400/25 bg-emerald-400/10 text-emerald-400',
  POST: 'border-amber-400/25 bg-amber-400/10 text-amber-400',
  PUT: 'border-sky-400/25 bg-sky-400/10 text-sky-400',
  DELETE: 'border-red-400/25 bg-red-400/10 text-red-400',
}

/* ─── Custom header rows ─────────────────────────────────────────────────── */

interface HeaderRow {
  id: number
  name: string
  value: string
}

let headerSeq = 1

interface HistoryEntry {
  id: number
  method: Method
  path: string
  status: number
  ms: number
  at: string
  body?: string
  auth: boolean
}

let historySeq = 1

/* ═══════════════════════════════════════════════════════════════════════════
   View
   ═══════════════════════════════════════════════════════════════════════════ */

export function PlaygroundView() {
  const apiKey = useOnyxBase((s) => s.apiKey)

  const [categoryId, setCategoryId] = useState('kv')
  const [endpointId, setEndpointId] = useState('set')
  const [method, setMethod] = useState<Method>('POST')
  const [pathParam, setPathParam] = useState('coins')
  const [queryParam, setQueryParam] = useState('default')
  const [body, setBody] = useState('{\n  "key": "coins",\n  "value": 500,\n  "collection": "default"\n}')
  /** Manual path edits override the template resolution until re-select. */
  const [pathOverride, setPathOverride] = useState<string | null>(null)

  const [headers, setHeaders] = useState<HeaderRow[]>([])

  const [response, setResponse] = useState<string | null>(null)
  const [status, setStatus] = useState<number | null>(null)
  const [duration, setDuration] = useState<number | null>(null)
  const [responseHeaders, setResponseHeaders] = useState<[string, string][]>([])
  const [showHeaders, setShowHeaders] = useState(false)
  const [loading, setLoading] = useState(false)
  const [history, setHistory] = useState<HistoryEntry[]>([])

  const category = CATEGORIES.find((c) => c.id === categoryId)!
  const endpoint = useMemo(
    () => category.endpoints.find((e) => e.id === endpointId) ?? category.endpoints[0],
    [category, endpointId],
  )

  const tokenForRequest = endpoint.authType === 'session' ? apiKey : null

  const buildPath = useCallback(() => {
    let p = endpoint.path
    if (endpoint.pathParams) {
      p = p.replace(`{${endpoint.pathParams.name}}`, encodeURIComponent(pathParam || ''))
    }
    if (endpoint.queryParams && queryParam) {
      p += `${p.includes('?') ? '&' : '?'}${endpoint.queryParams.name}=${encodeURIComponent(queryParam)}`
    }
    return p
  }, [endpoint, pathParam, queryParam])

  const effectivePath = pathOverride ?? buildPath()

  const selectEndpoint = useCallback((catId: string, epId: string) => {
    const cat = CATEGORIES.find((c) => c.id === catId)!
    const ep = cat.endpoints.find((e) => e.id === epId)!
    setCategoryId(catId)
    setEndpointId(epId)
    setMethod(ep.method)
    setPathParam(ep.pathParams?.placeholder ?? '')
    setQueryParam(ep.queryParams?.default ?? '')
    setBody(ep.body ?? '')
    setPathOverride(null)
    setResponse(null)
    setStatus(null)
    setDuration(null)
    setResponseHeaders([])
  }, [])

  function reRun(h: HistoryEntry) {
    setMethod(h.method)
    setPathOverride(h.path)
    setBody(h.body ?? '')
    void run(h.path, h.method, h.body, h.auth)
  }

  async function run(pathArg?: string, methodArg?: Method, bodyArg?: string, authArg?: boolean) {
    const path = pathArg ?? effectivePath
    const m = methodArg ?? method
    const b = bodyArg ?? body
    const useAuth = authArg ?? (endpoint.authType === 'session')
    setLoading(true)
    setResponse(null)
    setStatus(null)
    setResponseHeaders([])
    const start = performance.now()
    try {
      const headersInit: Record<string, string> = {}
      if (useAuth && apiKey) headersInit.Authorization = `Bearer ${apiKey}`
      for (const h of headers) {
        const name = h.name.trim()
        if (name) headersInit[name] = h.value
      }
      if ((m === 'POST' || m === 'PUT') && b.trim()) headersInit['Content-Type'] = 'application/json'
      const res = await fetch(path, {
        method: m,
        headers: headersInit,
        body: (m === 'POST' || m === 'PUT') && b.trim() ? b : undefined,
      })
      const text = await res.text()
      const elapsed = Math.round(performance.now() - start)
      setStatus(res.status)
      setDuration(elapsed)
      setResponse(pretty(text))
      setResponseHeaders(
        [...res.headers.entries()].map(([k, v]) => [k, v] as [string, string]),
      )
      setHistory((prev) =>
        [
          {
            id: historySeq++,
            method: m,
            path,
            status: res.status,
            ms: elapsed,
            at: new Date().toLocaleTimeString(),
            body: (m === 'POST' || m === 'PUT') && b.trim() ? b : undefined,
            auth: useAuth,
          },
          ...prev,
        ].slice(0, 10),
      )
      if (!res.ok) toast.error(`HTTP ${res.status}`)
    } catch (err) {
      setDuration(Math.round(performance.now() - start))
      setStatus(0)
      setResponse(String(err))
      toast.error('Request failed')
    } finally {
      setLoading(false)
    }
  }

  const buildCurl = useCallback(() => {
    const path = effectivePath
    const curl: string[] = [`curl -X ${method} \\`, `  '${path}' \\`]
    if (tokenForRequest) {
      const masked = maskKey(apiKey ?? '')
      curl.push(`  -H 'Authorization: Bearer ${masked}' \\`)
    }
    for (const h of headers) {
      if (h.name.trim()) curl.push(`  -H '${h.name.trim()}: ${h.value}' \\`)
    }
    if ((method === 'POST' || method === 'PUT') && body.trim()) {
      curl.push(`  -H 'Content-Type: application/json' \\`, `  -d '${body.replace(/\n/g, ' ')}'`)
    } else {
      // strip trailing backslash from last line
      curl[curl.length - 1] = curl[curl.length - 1].replace(/ \\$/, '')
    }
    return curl.join('\n')
  }, [effectivePath, method, tokenForRequest, apiKey, headers, body])

  const copyCurl = useCallback(async () => {
    await navigator.clipboard.writeText(buildCurl())
    toast.success('cURL copied')
  }, [buildCurl])

  const copyResponse = useCallback(async () => {
    if (!response) return
    await navigator.clipboard.writeText(response)
    toast.success('Response copied')
  }, [response])

  function formatJson() {
    try {
      const parsed = JSON.parse(body)
      setBody(JSON.stringify(parsed, null, 2))
      toast.success('JSON formatted')
    } catch {
      toast.error('Body is not valid JSON')
    }
  }

  const totalEndpoints = CATEGORIES.reduce((n, c) => n + c.endpoints.length, 0)

  return (
    <div>
      <PageHeader
        title="API Explorer"
        description="Fire real, session-authenticated requests against the deployed v1 surface — auth is injected from your session key."
      />

      <div className="grid gap-3 lg:grid-cols-[280px_1fr]">
        {/* ── Left: endpoint catalog (all groups, scrollable) ── */}
        <div className="panel max-h-[calc(100vh-16rem)] self-start overflow-y-auto scroll-slim">
          {CATEGORIES.map((cat) => (
            <div key={cat.id} className="border-b border-zinc-800/60 last:border-0">
              <div className="sticky top-0 z-10 flex items-center gap-2 border-b border-zinc-800/60 bg-[#0c0c0f] px-3 py-1.5">
                <span className="text-[10px] font-medium uppercase tracking-wider text-zinc-500">{cat.label}</span>
                <span className="ml-auto font-mono text-[9px] text-zinc-600">{cat.endpoints.length}</span>
              </div>
              <div className="py-1">
                {cat.endpoints.map((ep) => {
                  const active = ep.id === endpointId && cat.id === categoryId
                  return (
                    <button
                      key={ep.id}
                      onClick={() => selectEndpoint(cat.id, ep.id)}
                      className={cn(
                        'flex w-full flex-col gap-0.5 px-2.5 py-1.5 text-left transition-colors',
                        active ? 'bg-zinc-800/60' : 'hover:bg-zinc-900/50',
                      )}
                    >
                      <span className="flex items-center gap-1.5">
                        <span className={cn('rounded border px-1 py-px font-mono text-[9px] font-semibold uppercase', METHOD_BADGE[ep.method])}>
                          {ep.method}
                        </span>
                        <span className="min-w-0 flex-1 truncate font-mono text-[11px] text-zinc-300">{ep.path}</span>
                      </span>
                      <span className="truncate text-[10px] text-zinc-600">{ep.label}</span>
                    </button>
                  )
                })}
              </div>
            </div>
          ))}
        </div>

        {/* ── Right: request builder + response ── */}
        <div className="min-w-0 space-y-3">
          {/* Request panel */}
          <div className="panel p-4">
            <div className="mb-3 flex items-center justify-between">
              <h3 className="text-xs font-medium uppercase tracking-wider text-zinc-400">Request</h3>
              {endpoint.desc && <span className="max-w-md truncate text-[11px] text-zinc-600">{endpoint.desc}</span>}
            </div>

            {/* Method + path */}
            <div className="flex gap-2">
              <MethodSelect value={method} onChange={setMethod} />
              <input
                value={effectivePath}
                onChange={(e) => setPathOverride(e.target.value)}
                spellCheck={false}
                className="h-8 min-w-0 flex-1 rounded-md border border-zinc-800 bg-[#0c0c0f] px-2.5 font-mono text-[13px] text-zinc-200 placeholder:text-zinc-600 focus:border-emerald-400/40 focus:outline-none"
                aria-label="Request path"
              />
              <Button
                onClick={() => void run()}
                disabled={loading}
                className="h-8 shrink-0 bg-emerald-500 px-3 text-[13px] text-emerald-950 hover:bg-emerald-400"
              >
                {loading ? <Loader2 className="size-3.5 animate-spin" /> : <Play className="size-3.5" />} Send
              </Button>
            </div>
            {pathOverride !== null && (
              <button
                onClick={() => setPathOverride(null)}
                className="mt-1 inline-flex items-center gap-1 font-mono text-[10px] text-amber-400 hover:text-amber-300"
              >
                <RotateCcw className="size-3" /> reset to template path
              </button>
            )}

            {/* Path + query param builders (only when the endpoint defines them) */}
            {(endpoint.pathParams || endpoint.queryParams) && (
              <div className="mt-3 grid gap-2 sm:grid-cols-2">
                {endpoint.pathParams && (
                  <div className="space-y-1">
                    <label className="font-mono text-[10px] uppercase tracking-wider text-zinc-500">
                      path · {`{${endpoint.pathParams.name}}`}
                    </label>
                    <input
                      value={pathParam}
                      onChange={(e) => {
                        setPathParam(e.target.value)
                        setPathOverride(null)
                      }}
                      placeholder={endpoint.pathParams.placeholder}
                      className="h-8 w-full rounded-md border border-zinc-800 bg-[#0c0c0f] px-2.5 font-mono text-[12px] text-zinc-200 placeholder:text-zinc-600 focus:border-emerald-400/40 focus:outline-none"
                    />
                  </div>
                )}
                {endpoint.queryParams && (
                  <div className="space-y-1">
                    <label className="font-mono text-[10px] uppercase tracking-wider text-zinc-500">
                      query · {endpoint.queryParams.name}
                    </label>
                    <input
                      value={queryParam}
                      onChange={(e) => {
                        setQueryParam(e.target.value)
                        setPathOverride(null)
                      }}
                      placeholder="default"
                      className="h-8 w-full rounded-md border border-zinc-800 bg-[#0c0c0f] px-2.5 font-mono text-[12px] text-zinc-200 placeholder:text-zinc-600 focus:border-emerald-400/40 focus:outline-none"
                    />
                  </div>
                )}
              </div>
            )}

            {/* Headers: auto auth + editable custom rows */}
            <div className="mt-3 space-y-1.5">
              <div className="flex items-center justify-between">
                <label className="font-mono text-[10px] uppercase tracking-wider text-zinc-500">Headers</label>
                <button
                  onClick={() => setHeaders((h) => [...h, { id: headerSeq++, name: '', value: '' }])}
                  className="font-mono text-[10px] text-emerald-400 hover:text-emerald-300"
                >
                  + add header
                </button>
              </div>
              <div className="panel-sub flex items-center gap-2 px-2.5 py-1.5">
                <span className="font-mono text-[10px] text-zinc-600">
                  {tokenForRequest ? 'Authorization' : 'authorization'}
                </span>
                <span className="min-w-0 flex-1 truncate font-mono text-[11px] text-zinc-500">
                  {tokenForRequest ? `Bearer ${maskKey(apiKey ?? '')}` : '(none — public endpoint)'}
                </span>
                <span className="rounded border border-zinc-800 px-1 py-px font-mono text-[9px] uppercase text-zinc-600">auto</span>
              </div>
              {headers.map((h) => (
                <div key={h.id} className="flex items-center gap-1.5">
                  <input
                    value={h.name}
                    onChange={(e) => setHeaders((prev) => prev.map((x) => (x.id === h.id ? { ...x, name: e.target.value } : x)))}
                    placeholder="X-Custom-Header"
                    spellCheck={false}
                    className="h-7 w-36 rounded-md border border-zinc-800 bg-[#0c0c0f] px-2 font-mono text-[11px] text-zinc-200 placeholder:text-zinc-600 focus:border-emerald-400/40 focus:outline-none"
                  />
                  <input
                    value={h.value}
                    onChange={(e) => setHeaders((prev) => prev.map((x) => (x.id === h.id ? { ...x, value: e.target.value } : x)))}
                    placeholder="value"
                    spellCheck={false}
                    className="h-7 min-w-0 flex-1 rounded-md border border-zinc-800 bg-[#0c0c0f] px-2 font-mono text-[11px] text-zinc-200 placeholder:text-zinc-600 focus:border-emerald-400/40 focus:outline-none"
                  />
                  <button
                    onClick={() => setHeaders((prev) => prev.filter((x) => x.id !== h.id))}
                    className="grid size-6 shrink-0 place-items-center rounded text-zinc-600 hover:text-red-400"
                    aria-label="Remove header"
                  >
                    <Trash2 className="size-3" />
                  </button>
                </div>
              ))}
            </div>

            {/* Body (POST/PUT) */}
            {(method === 'POST' || method === 'PUT') && (
              <div className="mt-3 space-y-1.5">
                <div className="flex items-center justify-between">
                  <label className="font-mono text-[10px] uppercase tracking-wider text-zinc-500">Body · JSON</label>
                  <button onClick={formatJson} className="font-mono text-[10px] text-emerald-400 hover:text-emerald-300">
                    format
                  </button>
                </div>
                <Textarea
                  value={body}
                  onChange={(e) => setBody(e.target.value)}
                  spellCheck={false}
                  className="min-h-[110px] resize-y border-zinc-800 bg-[#0c0c0f] font-mono text-[12px] text-zinc-200 focus:border-emerald-400/40"
                  aria-label="Request body"
                />
              </div>
            )}

            {/* cURL export */}
            <div className="mt-3 space-y-1.5">
              <div className="flex items-center justify-between">
                <label className="flex items-center gap-1.5 font-mono text-[10px] uppercase tracking-wider text-zinc-500">
                  <Terminal className="size-3" /> cURL
                </label>
                <button onClick={() => void copyCurl()} className="flex items-center gap-1 font-mono text-[10px] text-zinc-400 hover:text-zinc-200">
                  <Copy className="size-3" /> copy
                </button>
              </div>
              <pre className="max-h-40 overflow-x-auto whitespace-pre-wrap break-all rounded-md border border-zinc-800 bg-[#0c0c0f] p-2.5 font-mono text-[11px] leading-relaxed text-emerald-400/90">
                {buildCurl()}
              </pre>
            </div>
          </div>

          {/* Response panel */}
          <div className="panel p-4">
            <div className="mb-3 flex flex-wrap items-center gap-2">
              <h3 className="text-xs font-medium uppercase tracking-wider text-zinc-400">Response</h3>
              <div className="ml-auto flex items-center gap-2">
                {status !== null && (
                  <span className="flex items-center gap-2 font-mono text-[11px]">
                    <span
                      className={cn(
                        'rounded border px-1.5 py-px font-mono text-[10px] tabular',
                        status >= 200 && status < 300
                          ? 'border-emerald-400/25 bg-emerald-400/10 text-emerald-400'
                          : 'border-red-400/25 bg-red-400/10 text-red-400',
                      )}
                    >
                      {status === 0 ? 'ERR' : status}
                    </span>
                    {duration !== null && <span className="tabular text-zinc-500">{duration}ms</span>}
                  </span>
                )}
                {responseHeaders.length > 0 && (
                  <button
                    onClick={() => setShowHeaders((v) => !v)}
                    className="flex items-center gap-1 font-mono text-[10px] text-zinc-500 hover:text-zinc-300"
                    aria-expanded={showHeaders}
                  >
                    {responseHeaders.length} headers <ChevronDown className={cn('size-3 transition-transform', showHeaders && 'rotate-180')} />
                  </button>
                )}
                {response && (
                  <button onClick={() => void copyResponse()} className="flex items-center gap-1 font-mono text-[10px] text-zinc-400 hover:text-zinc-200">
                    <Copy className="size-3" /> copy
                  </button>
                )}
              </div>
            </div>

            {/* Collapsible response headers */}
            {showHeaders && responseHeaders.length > 0 && (
              <div className="panel-sub mb-2 max-h-40 overflow-y-auto scroll-slim p-2">
                {responseHeaders.map(([k, v]) => (
                  <div key={k} className="flex gap-2 px-1 py-0.5 font-mono text-[10px] leading-relaxed">
                    <span className="w-40 shrink-0 truncate text-zinc-500">{k}</span>
                    <span className="min-w-0 flex-1 break-all text-zinc-400">{v}</span>
                  </div>
                ))}
              </div>
            )}

            <div className="panel-sub min-h-48 overflow-auto scroll-slim p-3">
              {response ? (
                <JsonBody text={response} />
              ) : (
                <div className="grid h-full min-h-44 place-items-center font-mono text-[11px] text-zinc-600">
                  Send a request to see the response here.
                </div>
              )}
            </div>
          </div>

          {/* History — last 10, click to re-run */}
          {history.length > 0 && (
            <div className="panel self-start">
              <div className="flex items-center justify-between border-b border-zinc-800 px-4 py-2.5">
                <h3 className="text-xs font-medium uppercase tracking-wider text-zinc-400">History</h3>
                <button onClick={() => setHistory([])} className="font-mono text-[10px] text-zinc-500 hover:text-zinc-300">
                  clear
                </button>
              </div>
              <div className="max-h-56 overflow-y-auto scroll-slim">
                {history.map((h) => (
                  <button
                    key={h.id}
                    onClick={() => reRun(h)}
                    className="flex w-full items-center gap-2 px-4 py-1.5 text-left transition-colors hover:bg-zinc-900/50"
                    title="Re-run this request"
                  >
                    <span className={cn('rounded border px-1 py-px font-mono text-[9px] font-semibold uppercase', METHOD_BADGE[h.method])}>
                      {h.method}
                    </span>
                    <span className="min-w-0 flex-1 truncate font-mono text-[11px] text-zinc-400">{h.path}</span>
                    <span
                      className={cn(
                        'shrink-0 font-mono text-[10px] tabular',
                        h.status >= 200 && h.status < 300 ? 'text-emerald-400' : 'text-red-400',
                      )}
                    >
                      {h.status === 0 ? 'ERR' : h.status}
                    </span>
                    <span className="shrink-0 font-mono text-[10px] tabular text-zinc-600">{h.ms}ms</span>
                    <span className="hidden shrink-0 font-mono text-[10px] text-zinc-600 sm:block">{h.at}</span>
                  </button>
                ))}
              </div>
            </div>
          )}
        </div>
      </div>

      <div className="mt-3 font-mono text-[11px] text-zinc-600">
        {totalEndpoints} endpoints across {CATEGORIES.length} categories · same-origin · session Bearer auth
      </div>
    </div>
  )
}

/* ── Method select — GET emerald / POST amber / PUT sky / DELETE red ── */
function MethodSelect({ value, onChange }: { value: Method; onChange: (m: Method) => void }) {
  const [open, setOpen] = useState(false)
  const METHODS: Method[] = ['GET', 'POST', 'PUT', 'DELETE']
  return (
    <div className="relative">
      <button
        onClick={() => setOpen((v) => !v)}
        className={cn(
          'flex h-8 w-24 items-center justify-center gap-1 rounded-md border font-mono text-[11px] font-semibold uppercase',
          METHOD_BADGE[value],
        )}
        aria-haspopup="listbox"
        aria-expanded={open}
      >
        {value} <ChevronDown className="size-3" />
      </button>
      {open && (
        <>
          <div className="fixed inset-0 z-20" onClick={() => setOpen(false)} aria-hidden="true" />
          <div className="absolute left-0 top-9 z-30 w-24 overflow-hidden rounded-md border border-zinc-800 bg-[#101013] py-1 shadow-lg">
            {METHODS.map((m) => (
              <button
                key={m}
                onClick={() => {
                  onChange(m)
                  setOpen(false)
                }}
                className={cn(
                  'block w-full px-3 py-1.5 text-left font-mono text-[11px] font-semibold uppercase',
                  m === value ? 'bg-zinc-800/60 text-zinc-100' : 'text-zinc-400 hover:bg-zinc-800/40 hover:text-zinc-200',
                )}
                role="option"
                aria-selected={m === value}
              >
                {m}
              </button>
            ))}
          </div>
        </>
      )}
    </div>
  )
}

/* ── Response body with light JSON colorization (no new deps) ── */
function JsonBody({ text }: { text: string }) {
  const nodes = useMemo(() => colorize(text), [text])
  return <pre className="whitespace-pre-wrap break-words font-mono text-[12px] leading-relaxed">{nodes}</pre>
}

/** Tokenize pretty JSON-ish text into colored spans: keys zinc-200, strings
 *  emerald-400, numbers amber-400, booleans/null fuchsia-400, punctuation zinc-600. */
function colorize(text: string): ReactNode[] {
  const out: ReactNode[] = []
  const re = /("(?:[^"\\]|\\.)*")(\s*:)?|(-?\d+(?:\.\d+)?)|(\btrue\b|\bfalse\b|\bnull\b)|([{}[\],:])/g
  let last = 0
  let m: RegExpExecArray | null
  let key = 0
  while ((m = re.exec(text)) !== null) {
    if (m.index > last) out.push(<span key={key++} className="text-zinc-400">{text.slice(last, m.index)}</span>)
    if (m[1] !== undefined) {
      if (m[2] !== undefined) {
        // key
        out.push(<span key={key++} className="text-zinc-200">{m[1]}</span>)
        out.push(<span key={key++} className="text-zinc-600">{m[2]}</span>)
      } else {
        // string value
        out.push(<span key={key++} className="text-emerald-400">{m[1]}</span>)
      }
    } else if (m[3] !== undefined) {
      out.push(<span key={key++} className="text-amber-400">{m[3]}</span>)
    } else if (m[4] !== undefined) {
      out.push(<span key={key++} className="text-fuchsia-400">{m[4]}</span>)
    } else if (m[5] !== undefined) {
      out.push(<span key={key++} className="text-zinc-600">{m[5]}</span>)
    }
    last = m.index + m[0].length
  }
  if (last < text.length) out.push(<span key={key++} className="text-zinc-400">{text.slice(last)}</span>)
  return out
}

function pretty(text: string): string {
  try {
    return JSON.stringify(JSON.parse(text), null, 2)
  } catch {
    return text
  }
}
