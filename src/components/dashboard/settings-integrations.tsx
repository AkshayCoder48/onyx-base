'use client'

import { useMemo, useState } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import {
  AlertTriangle,
  Braces,
  CheckCircle2,
  Clock,
  Code2,
  Copy,
  FileText,
  KeyRound,
  Loader2,
  Lock,
  MessageSquare,
  Plus,
  Save,
  Send,
  ShieldAlert,
  ShieldCheck,
  Trash2,
} from 'lucide-react'
import { useApi } from '@/lib/api'
import { useOnyxBase } from '@/lib/store'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Textarea } from '@/components/ui/textarea'
import { PanelHeader } from './shared'
import { toast } from 'sonner'

/* ═══════════════════════════════════════════════════════════════════════════
   SETTINGS · INTEGRATIONS — the MCPEmail engine, folded in with
   EVERY function preserved: named MCPEmail credentials CRUD (/api/credentials*),
   the composer (POST /api/email/send with live $VAR_NAME$ detection), template
   CRUD, request logs, the Telegram bridge status, and the curl reference.
   Query keys unchanged: ['email-credentials'], ['email-templates'],
   ['email-requests'], ['telegram-config-bridge'].
   Containers restyled to the dark panel design language.
   ═══════════════════════════════════════════════════════════════════════════ */

// ─────────────────────────────────────────────────────────────────────────────
// Types — mirror the API response shapes (all credential views are MASKED).
// ─────────────────────────────────────────────────────────────────────────────

interface CredentialView {
  name: string
  apiKeyMasked: string
  label: string | null
  fromName: string | null
  rateLimitPerMin: number | null
  createdAt: string
  updatedAt: string
  lastUsedAt: string | null
}

interface CredentialsResponse {
  credentials: CredentialView[]
  max: number
}

interface ConnectResponse {
  credential: CredentialView
  connection: {
    ok: boolean
    protocolVersion?: string
    serverName?: string
    serverVersion?: string
    inboxes?: { inbox_id: string; email: string; provider: string }[]
    inboxCount?: number
    warning?: string
  }
  request_id?: string
}

interface TemplateView {
  name: string
  subject: string
  body: string
  htmlBody: string | null
  variables: string[]
  updatedAt: string
}

interface TelegramConfigResponse {
  customConfig: {
    chatId: string
    label: string | null
    hasCustomBotToken: boolean
    botApiBaseUrl: string | null
    updatedAt: string
  } | null
  effectiveChatIdMasked: string
  envBotConfigured: boolean
  hasCustomBotToken: boolean
}

interface SendResponse {
  ok: boolean
  success: boolean
  message: string
  request_id: string
  credential: string
  recipients: number
  variables_applied: string[]
  latency_ms: number
  upstream_message_id?: string
  upstream_notes?: string[]
}

interface RecentRequest {
  request_id: string
  ts: string
  endpoint: string
  credential: string
  status: 'sent' | 'failed'
  latency_ms: number
  upstream_status?: number
  error_code?: string
}

/** Client-side $VAR_NAME$ detection — same pattern as the server engine. */
function detectVariables(...texts: (string | undefined)[]): string[] {
  const seen = new Set<string>()
  const re = /\$([A-Za-z_][A-Za-z0-9_]*)\$/g
  for (const text of texts) {
    if (!text) continue
    let m: RegExpExecArray | null
    re.lastIndex = 0
    while ((m = re.exec(text)) !== null) seen.add(m[1])
  }
  return [...seen]
}

const labelCls = 'text-[11px] font-medium uppercase tracking-wider text-zinc-500'
const inputCls =
  'h-8 border-zinc-800 bg-[#0c0c0f] text-[13px] text-zinc-200 placeholder:text-zinc-600 focus:border-emerald-400/40'

// ─────────────────────────────────────────────────────────────────────────────
// Tab entry
// ─────────────────────────────────────────────────────────────────────────────

export function IntegrationsTab() {
  const api = useApi()
  const qc = useQueryClient()
  const { data: credData, refetch: refetchCreds } = useQuery({
    queryKey: ['email-credentials'],
    queryFn: () => api<CredentialsResponse>('/api/credentials'),
  })
  const credentials = credData?.credentials ?? []

  function refresh() {
    refetchCreds()
    qc.invalidateQueries({ queryKey: ['email-credentials'] })
    qc.invalidateQueries({ queryKey: ['email-requests'] })
    qc.invalidateQueries({ queryKey: ['email-templates'] })
  }

  return (
    <div className="max-w-3xl space-y-3">
      <PrivacyNote />
      <StatusBanner credentials={credentials} />
      <CredentialsPanel credentials={credentials} onSaved={refresh} />
      <TelegramBridgePanel />
      <ComposerPanel credentials={credentials} onSent={refresh} />
      <TemplatesPanel onChanged={refresh} />
      <RecentSendsPanel />
      <ApiReferencePanel />
    </div>
  )
}

// ─────────────────────────────────────────────────────────────────────────────
// Privacy disclaimer (PRD §2 — shown BEFORE connecting MCPEmail/Telegram)
// ─────────────────────────────────────────────────────────────────────────────

function PrivacyNote() {
  const [dismissed, setDismissed] = useState(false)
  if (dismissed) {
    return (
      <button
        onClick={() => setDismissed(false)}
        className="flex w-full items-center gap-2 rounded-md border border-amber-400/30 bg-amber-400/10 px-4 py-2.5 text-left text-[11px] text-amber-400 transition-colors hover:bg-amber-400/15"
      >
        <ShieldAlert className="size-3.5 shrink-0" />
        <span className="font-medium">Privacy disclaimer</span>
        <span className="text-amber-400/70">— tap to re-read before connecting credentials</span>
      </button>
    )
  }
  return (
    <div className="panel p-4">
      <div className="flex items-start gap-3">
        <ShieldAlert className="mt-0.5 size-4 shrink-0 text-amber-400" />
        <div className="min-w-0 flex-1">
          <h3 className="text-[13px] font-semibold text-amber-400">Privacy Disclaimer</h3>
          <div className="mt-2 space-y-2 text-[12px] leading-relaxed text-zinc-400">
            <p>
              For <strong className="text-zinc-200">private or sensitive email automation</strong>, use{' '}
              <strong className="text-zinc-200">your own Telegram credentials</strong> (bot + channel in Settings →
              General → Telegram) and <strong className="text-zinc-200">your own MCPEmail API key</strong>. Do not use
              credentials belonging to another person.
            </p>
            <ul className="list-none space-y-1.5">
              <li className="flex gap-2">
                <CheckCircle2 className="mt-0.5 size-3.5 shrink-0 text-amber-400" />
                <span>Your <code className="font-mono text-[11px]">mcpe_*</code> key is a <strong className="text-zinc-200">user-owned credential</strong> — used only to execute requests on your behalf, never exposed, logged, or reused for other users.</span>
              </li>
              <li className="flex gap-2">
                <CheckCircle2 className="mt-0.5 size-3.5 shrink-0 text-amber-400" />
                <span>Telegram credentials/configuration belong to <strong className="text-zinc-200">you</strong> — your named credentials are mirrored to your private pinned manifest.</span>
              </li>
              <li className="flex gap-2">
                <AlertTriangle className="mt-0.5 size-3.5 shrink-0 text-amber-400" />
                <span>The <strong className="text-zinc-200">platform API key</strong> (<code className="font-mono text-[11px]">kv_live_*</code>) only authorizes access to this automation service. The <strong className="text-zinc-200">MCPEmail key</strong> is what authenticates with MCPEmail. <strong className="text-zinc-200">Never confuse the two.</strong></span>
              </li>
            </ul>
          </div>
          <Button
            size="sm"
            variant="outline"
            className="mt-3 h-7 border-amber-400/30 bg-transparent text-[11px] text-amber-400 hover:bg-amber-400/10"
            onClick={() => setDismissed(true)}
          >
            Understood — dismiss
          </Button>
        </div>
      </div>
    </div>
  )
}

// ─────────────────────────────────────────────────────────────────────────────
// Status banner
// ─────────────────────────────────────────────────────────────────────────────

function StatusBanner({ credentials }: { credentials: CredentialView[] }) {
  const connected = credentials.length > 0
  return (
    <div className={connected ? 'panel-sub border-emerald-400/25 bg-emerald-400/10 p-3' : 'panel-sub border-amber-400/30 bg-amber-400/10 p-3'}>
      <div className="flex items-start gap-2.5">
        {connected ? (
          <CheckCircle2 className="mt-0.5 size-3.5 shrink-0 text-emerald-400" />
        ) : (
          <AlertTriangle className="mt-0.5 size-3.5 shrink-0 text-amber-400" />
        )}
        <div className="min-w-0 text-[12px]">
          <div className="font-medium text-zinc-200">
            {connected
              ? `${credentials.length} credential${credentials.length === 1 ? '' : 's'} connected`
              : 'No MCPEmail credentials connected'}
          </div>
          <p className="mt-0.5 text-[11px] leading-relaxed text-zinc-500">
            {connected ? (
              <>
                Sends reference a credential <strong className="text-zinc-300">by name</strong> — the raw key never
                leaves the server.{' '}
                <span className="font-mono text-emerald-400">
                  {credentials.map((c) => c.name).slice(0, 4).join(', ')}
                  {credentials.length > 4 ? ` +${credentials.length - 4} more` : ''}
                </span>
              </>
            ) : (
              <>
                Connect a named credential below to enable{' '}
                <code className="font-mono">POST /api/email/send</code>. There is no project-wide fallback key — the
                API <strong className="text-zinc-300">fails closed</strong> without your credential.
              </>
            )}
          </p>
        </div>
      </div>
    </div>
  )
}

// ─────────────────────────────────────────────────────────────────────────────
// Credentials panel — named credential manager (add / update / delete)
// ─────────────────────────────────────────────────────────────────────────────

function CredentialsPanel({
  credentials,
  onSaved,
}: {
  credentials: CredentialView[]
  onSaved: () => void
}) {
  const api = useApi()
  const [name, setName] = useState('')
  const [apiKey, setApiKey] = useState('')
  const [label, setLabel] = useState('')
  const [fromName, setFromName] = useState('')
  const [rateLimit, setRateLimit] = useState('')
  const [showKey, setShowKey] = useState(false)
  const [saving, setSaving] = useState(false)
  const [deleting, setDeleting] = useState<string | null>(null)
  const [editing, setEditing] = useState<string | null>(null)

  // Form fields are seeded directly in the edit button's click handler (no
  // effect-sync — cascading setState in effects trips the compiler lint and
  // re-seeding on every credentials refresh would clobber in-progress edits).

  async function save() {
    const trimmedName = name.trim()
    const trimmedKey = apiKey.trim()
    if (!trimmedName) {
      toast.error('Enter a credential name (e.g. personal_email)')
      return
    }
    if (!/^[A-Za-z0-9_][A-Za-z0-9_-]{0,63}$/.test(trimmedName)) {
      toast.error('Name: 1–64 chars, letters/digits/_/-, no leading dash')
      return
    }
    if (!trimmedKey && !editing) {
      toast.error('Paste your MCPEmail API key (mcpe_…) first')
      return
    }
    if (trimmedKey && (!trimmedKey.startsWith('mcpe_') || trimmedKey.length < 25)) {
      toast.error('Key must start with "mcpe_" and be at least 25 chars (e.g. mcpe_4c7b1e9a0d5f…)')
      return
    }
    setSaving(true)
    try {
      const res = await api<ConnectResponse>('/api/credentials/connect', {
        method: 'POST',
        body: JSON.stringify({
          name: trimmedName,
          ...(trimmedKey ? { apiKey: trimmedKey } : {}),
          label: label.trim() || undefined,
          fromName: fromName.trim() || undefined,
          rateLimitPerMin: rateLimit.trim() ? Number(rateLimit.trim()) : null,
          testConnection: true,
        }),
      })
      if (res.connection?.ok) {
        toast.success(
          `Connected as "${trimmedName}" — MCPEmails ${res.connection.serverName} v${res.connection.serverVersion}`,
        )
        if (res.connection.warning) {
          toast.error(res.connection.warning, { duration: 9000 })
        } else if (res.connection.inboxes?.length) {
          toast.info(
            `${res.connection.inboxes.length} inbox(es): ${res.connection.inboxes
              .slice(0, 3)
              .map((i) => i.email)
              .join(', ')}${res.connection.inboxes.length > 3 ? '…' : ''}`,
          )
        }
      } else {
        toast.success(`Saved "${trimmedName}" (connection test skipped)`)
      }
      setApiKey('')
      setEditing(null)
      setName('')
      setLabel('')
      setFromName('')
      setRateLimit('')
      onSaved()
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Save failed')
    } finally {
      setSaving(false)
    }
  }

  async function remove(credName: string) {
    if (!confirm(`Delete credential "${credName}"? Sends referencing it will fail closed (no fallback).`)) return
    setDeleting(credName)
    try {
      await api(`/api/credentials/${encodeURIComponent(credName)}`, { method: 'DELETE' })
      toast.success(`Credential "${credName}" deleted`)
      if (editing === credName) {
        setEditing(null)
        setName('')
        setApiKey('')
      }
      onSaved()
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Delete failed')
    } finally {
      setDeleting(null)
    }
  }

  return (
    <div className="panel">
      <PanelHeader
        title="MCPEmail credentials"
        meta={<span className="font-mono">{credentials.length} / 20</span>}
      />

      <div className="border-b border-zinc-800/60 px-4 py-3">
        <div className="flex items-start gap-2.5">
          <ShieldCheck className="mt-0.5 size-3.5 shrink-0 text-emerald-400" />
          <p className="text-[11px] leading-relaxed text-zinc-400">
            Get your key from{' '}
            <a
              href="https://mcpemails.com/dashboard/api-keys"
              target="_blank"
              rel="noopener noreferrer"
              className="text-emerald-400 underline underline-offset-2"
            >
              mcpemails.com → Dashboard → API Keys
            </a>
            . Select the <code className="font-mono">send:email</code> scope (plus{' '}
            <code className="font-mono">read:email</code> for the connection test). The key is stored only in YOUR
            account (mirrored to YOUR Telegram manifest) and returned masked — never to the browser again.
          </p>
        </div>
      </div>

      {/* Existing credentials list */}
      {credentials.length > 0 && (
        <div className="space-y-2 border-b border-zinc-800/60 px-4 py-3">
          {credentials.map((cred) => (
            <div
              key={cred.name}
              className="flex flex-wrap items-center gap-3 rounded-md border border-zinc-800 bg-[#0c0c0f] px-3 py-2.5"
            >
              <div className="min-w-0 flex-1">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="font-mono text-[12px] font-medium text-emerald-400">{cred.name}</span>
                  <span className="font-mono text-[10px] text-zinc-500">{cred.apiKeyMasked}</span>
                  {cred.label && (
                    <span className="rounded border border-zinc-700 px-1.5 py-px font-mono text-[9px] text-zinc-400">{cred.label}</span>
                  )}
                  {cred.rateLimitPerMin != null && (
                    <span className="rounded border border-emerald-400/25 bg-emerald-400/10 px-1.5 py-px font-mono text-[9px] text-emerald-400">
                      {cred.rateLimitPerMin}/min cap
                    </span>
                  )}
                </div>
                <div className="mt-0.5 font-mono text-[10px] text-zinc-600">
                  {cred.fromName ? `label: ${cred.fromName} · ` : ''}
                  {cred.lastUsedAt ? `last used ${new Date(cred.lastUsedAt).toLocaleString()}` : 'never used'}
                </div>
              </div>
              <div className="flex items-center gap-1">
                <Button
                  size="sm"
                  variant="ghost"
                  className="h-7 px-2 text-[11px] text-zinc-500 hover:text-zinc-200"
                  onClick={() => {
                    if (editing === cred.name) {
                      setEditing(null)
                    } else {
                      // Seed the form from this credential in the same gesture
                      // that starts editing (see note above the save fn).
                      setEditing(cred.name)
                      setName(cred.name)
                      setLabel(cred.label ?? '')
                      setFromName(cred.fromName ?? '')
                      setRateLimit(cred.rateLimitPerMin != null ? String(cred.rateLimitPerMin) : '')
                      setApiKey('')
                    }
                  }}
                >
                  {editing === cred.name ? 'Cancel' : 'Update'}
                </Button>
                <Button
                  size="sm"
                  variant="ghost"
                  className="h-7 px-2 text-[11px] text-zinc-500 hover:text-red-400"
                  onClick={() => void remove(cred.name)}
                  disabled={deleting === cred.name}
                >
                  {deleting === cred.name ? <Loader2 className="size-3.5 animate-spin" /> : <Trash2 className="size-3.5" />}
                </Button>
              </div>
            </div>
          ))}
        </div>
      )}

      {/* Add / update form */}
      <div className="space-y-3 px-4 py-3">
        <div className="grid gap-3 sm:grid-cols-2">
          <div className="space-y-1.5">
            <Label htmlFor="cred-name" className={labelCls}>
              Credential name <span className="normal-case text-zinc-600">(e.g. personal_email)</span>
            </Label>
            <Input
              id="cred-name"
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="personal_email"
              className={`font-mono ${inputCls}`}
              disabled={Boolean(editing)}
              spellCheck={false}
            />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="cred-label" className={labelCls}>
              Label <span className="normal-case text-zinc-600">(optional)</span>
            </Label>
            <Input
              id="cred-label"
              value={label}
              onChange={(e) => setLabel(e.target.value)}
              placeholder="Personal inbox"
              className={inputCls}
            />
          </div>
        </div>

        <div className="space-y-1.5">
          <Label htmlFor="cred-key" className={`flex items-center gap-1.5 ${labelCls}`}>
            <Lock className="size-3" /> MCPEmail API key
            {editing && <span className="normal-case text-zinc-600">(leave blank to keep the saved key)</span>}
          </Label>
          <div className="relative">
            <Input
              id="cred-key"
              type={showKey ? 'text' : 'password'}
              value={apiKey}
              onChange={(e) => setApiKey(e.target.value)}
              placeholder={
                editing
                  ? '•••••••• (kept — paste a new key to rotate)'
                  : 'mcpe_4c7b1e9a0d5f38a2b6e04d17c9f2a58b3d6e0f1a2b4c6d8e0f2a4b6c8d0e1f3a'
              }
              className={`pr-16 font-mono ${inputCls}`}
              autoComplete="off"
              spellCheck={false}
            />
            <Button
              type="button"
              size="sm"
              variant="ghost"
              className="absolute right-1.5 top-1/2 h-6 -translate-y-1/2 px-2 text-[11px] text-zinc-500"
              onClick={() => setShowKey((v) => !v)}
            >
              {showKey ? 'Hide' : 'Show'}
            </Button>
          </div>
        </div>

        <div className="grid gap-3 sm:grid-cols-2">
          <div className="space-y-1.5">
            <Label htmlFor="cred-from" className={labelCls}>
              Sender name <span className="normal-case text-zinc-600">(label only — not forwarded)</span>
            </Label>
            <Input
              id="cred-from"
              value={fromName}
              onChange={(e) => setFromName(e.target.value)}
              placeholder="My App"
              className={inputCls}
            />
            <p className="text-[11px] leading-snug text-zinc-600">
              Your recipients see the sender name configured on your mcpemails.com inbox identity — MCPEmails has no
              per-send display-name argument.
            </p>
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="cred-rate" className={labelCls}>
              Custom rate limit <span className="normal-case text-zinc-600">(sends/min, blank = none)</span>
            </Label>
            <Input
              id="cred-rate"
              inputMode="numeric"
              value={rateLimit}
              onChange={(e) => setRateLimit(e.target.value.replace(/\D/g, '').slice(0, 5))}
              placeholder="30"
              className={inputCls}
            />
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2 pt-1">
          <Button
            size="sm"
            onClick={() => void save()}
            disabled={saving || (!apiKey.trim() && !editing) || !name.trim()}
            className="h-8 bg-emerald-500 text-[13px] text-emerald-950 hover:bg-emerald-400"
          >
            {saving ? <Loader2 className="size-4 animate-spin" /> : <Save className="size-4" />}
            {editing ? 'Update & test' : 'Save & test connection'}
          </Button>
          {editing && (
            <Button
              size="sm"
              variant="outline"
              className="h-8 border-zinc-800 bg-transparent text-[13px] text-zinc-400 hover:bg-zinc-800/40"
              onClick={() => {
                setEditing(null)
                setName('')
                setApiKey('')
                setLabel('')
                setFromName('')
                setRateLimit('')
              }}
            >
              Cancel edit
            </Button>
          )}
        </div>
      </div>
    </div>
  )
}

// ─────────────────────────────────────────────────────────────────────────────
// Telegram bridge panel — where the named credentials live (private channel)
// ─────────────────────────────────────────────────────────────────────────────

function TelegramBridgePanel() {
  const api = useApi()
  const { data } = useQuery({
    queryKey: ['telegram-config-bridge'],
    queryFn: () => api<TelegramConfigResponse>('/api/telegram/config'),
  })
  const custom = data?.customConfig ?? null
  const bridged = Boolean(custom || data?.effectiveChatIdMasked)

  return (
    <div className="panel">
      <PanelHeader
        title={
          <span className="flex items-center gap-2">
            <MessageSquare className="size-3.5 text-zinc-500" /> Telegram credential bridge
          </span>
        }
        meta={
          <span
            className={`rounded border px-1.5 py-px font-mono text-[9px] uppercase ${
              bridged ? 'border-emerald-400/25 bg-emerald-400/10 text-emerald-400' : 'border-zinc-800 text-zinc-500'
            }`}
          >
            {bridged ? 'private channel connected' : 'env default'}
          </span>
        }
      />
      <div className="px-4 py-3">
        <p className="text-[11px] leading-relaxed text-zinc-400">
          Your named credentials are stored inside <strong className="text-zinc-200">your own account</strong> and
          mirrored to your private pinned Telegram manifest — that channel is the durable credential store (it
          survives cold boots). For private work, use <strong className="text-zinc-200">your own</strong> bot + channel
          so the configuration is not shared with anyone.
        </p>
        <div className="mt-3 space-y-1.5 rounded-md border border-zinc-800 bg-[#0c0c0f] p-3 font-mono text-[11px]">
          <div className="flex justify-between gap-3">
            <span className="text-zinc-600">Effective chat</span>
            <span className="text-emerald-400">{data?.effectiveChatIdMasked || 'not configured'}</span>
          </div>
          <div className="flex justify-between gap-3">
            <span className="text-zinc-600">Bot</span>
            <span className="text-zinc-300">
              {data?.hasCustomBotToken ? 'your own bot token' : data?.envBotConfigured ? 'server default bot' : 'not configured'}
            </span>
          </div>
          {custom?.label && (
            <div className="flex justify-between gap-3">
              <span className="text-zinc-600">Channel label</span>
              <span className="text-zinc-300">{custom.label}</span>
            </div>
          )}
          <div className="flex justify-between gap-3">
            <span className="text-zinc-600">Bot API</span>
            <span className="text-zinc-300">{custom?.botApiBaseUrl || 'cloud (api.telegram.org)'}</span>
          </div>
        </div>
        <p className="mt-3 text-[10px] leading-relaxed text-zinc-600">
          Manage the channel in <strong className="text-zinc-400">Settings → General → Telegram</strong>, via{' '}
          <code className="font-mono">POST /api/telegram/connect</code>, or{' '}
          <code className="font-mono">GET /api/telegram/config</code>.
        </p>
      </div>
    </div>
  )
}

// ─────────────────────────────────────────────────────────────────────────────
// Composer — send a real email with live $VAR_NAME$ detection
// ─────────────────────────────────────────────────────────────────────────────

function ComposerPanel({
  credentials,
  onSent,
}: {
  credentials: CredentialView[]
  onSent: () => void
}) {
  const api = useApi()
  const [credential, setCredential] = useState('')
  const [to, setTo] = useState('')
  const [subject, setSubject] = useState('Hello $NAME$')
  const [body, setBody] = useState('Hello $NAME$,\n\nWelcome to Onyx Base.\n\nYour code: $OTP$')
  const [varValues, setVarValues] = useState<Record<string, string>>({})
  const [sending, setSending] = useState(false)
  const [result, setResult] = useState<SendResponse | null>(null)

  // Auto-select the first credential by derivation (no effect-sync state).
  const effectiveCredential = credential || (credentials.length > 0 ? credentials[0].name : '')

  const detected = useMemo(() => detectVariables(subject, body), [subject, body])

  async function send() {
    if (!effectiveCredential) {
      toast.error('Connect a credential first')
      return
    }
    const trimmedTo = to.trim()
    if (!trimmedTo || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(trimmedTo)) {
      toast.error('Enter a valid recipient email')
      return
    }
    setSending(true)
    setResult(null)
    try {
      const res = await api<SendResponse>('/api/email/send', {
        method: 'POST',
        body: JSON.stringify({
          credential: effectiveCredential,
          to: trimmedTo,
          subject,
          body,
          variables: varValues,
        }),
      })
      setResult(res)
      toast.success(`Sent — request ${res.request_id}`)
      onSent()
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Send failed')
    } finally {
      setSending(false)
    }
  }

  return (
    <div className="panel">
      <PanelHeader
        title={
          <span className="flex items-center gap-2">
            <Send className="size-3.5 text-zinc-500" /> Composer
          </span>
        }
        meta={<span className="font-mono">POST /api/email/send</span>}
      />
      <div className="space-y-3 px-4 py-3">
        <div className="grid gap-3 sm:grid-cols-2">
          <div className="space-y-1.5">
            <Label className={labelCls}>Credential</Label>
            <select
              value={effectiveCredential}
              onChange={(e) => setCredential(e.target.value)}
              className="h-8 w-full rounded-md border border-zinc-800 bg-[#0c0c0f] px-3 font-mono text-[13px] text-zinc-200 outline-none focus:border-emerald-400/40"
            >
              {credentials.length === 0 && <option value="">(none connected)</option>}
              {credentials.map((c) => (
                <option key={c.name} value={c.name}>
                  {c.name}
                </option>
              ))}
            </select>
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="compose-to" className={labelCls}>To</Label>
            <Input
              id="compose-to"
              type="email"
              value={to}
              onChange={(e) => setTo(e.target.value)}
              placeholder="recipient@example.com"
              className={inputCls}
            />
          </div>
        </div>

        <div className="space-y-1.5">
          <Label htmlFor="compose-subject" className={labelCls}>
            Subject <span className="normal-case text-zinc-600">($VAR_NAME$ supported)</span>
          </Label>
          <Input
            id="compose-subject"
            value={subject}
            onChange={(e) => setSubject(e.target.value)}
            className={inputCls}
          />
        </div>

        <div className="space-y-1.5">
          <Label htmlFor="compose-body" className={labelCls}>
            Message <span className="normal-case text-zinc-600">(plain text, $VAR_NAME$ supported)</span>
          </Label>
          <Textarea
            id="compose-body"
            value={body}
            onChange={(e) => setBody(e.target.value)}
            className="min-h-[110px] border-zinc-800 bg-[#0c0c0f] font-mono text-[12px] text-zinc-200 focus:border-emerald-400/40"
          />
        </div>

        {detected.length > 0 && (
          <div className="rounded-md border border-emerald-400/25 bg-emerald-400/10 p-3">
            <div className="mb-2 flex items-center gap-1.5 font-mono text-[10px] font-medium uppercase tracking-wider text-emerald-400">
              <Braces className="size-3" /> Variables detected ({detected.length})
            </div>
            <div className="grid gap-2 sm:grid-cols-2">
              {detected.map((v) => (
                <div key={v} className="flex items-center gap-2">
                  <span className="w-24 shrink-0 truncate font-mono text-[11px] text-emerald-400">${v}$</span>
                  <Input
                    value={varValues[v] ?? ''}
                    onChange={(e) => setVarValues((prev) => ({ ...prev, [v]: e.target.value }))}
                    placeholder={`value for ${v}`}
                    className="h-7 border-zinc-800 bg-[#0c0c0f] text-[12px] text-zinc-200 placeholder:text-zinc-600 focus:border-emerald-400/40"
                  />
                </div>
              ))}
            </div>
            <p className="mt-2 text-[10px] text-zinc-500">
              Missing variables are detected server-side too — the send fails closed with{' '}
              <code className="font-mono">missing_variable</code> instead of mailing half-rendered content.
            </p>
          </div>
        )}

        <div className="flex items-center gap-2 pt-1">
          <Button
            size="sm"
            onClick={() => void send()}
            disabled={sending || !effectiveCredential || !to.trim()}
            className="h-8 bg-emerald-500 text-[13px] text-emerald-950 hover:bg-emerald-400"
          >
            {sending ? <Loader2 className="size-4 animate-spin" /> : <Send className="size-4" />} Send email
          </Button>
          {result && (
            <span className="truncate font-mono text-[11px] text-zinc-600">
              {result.request_id} · {result.latency_ms}ms
              {result.upstream_message_id ? ` · msg ${result.upstream_message_id.slice(0, 12)}` : ''}
            </span>
          )}
        </div>

        {result && (
          <div className="space-y-1 rounded-md border border-emerald-400/25 bg-emerald-400/10 p-3 font-mono text-[11px]">
            <div className="flex items-center gap-1.5 font-medium text-emerald-400">
              <CheckCircle2 className="size-3.5" /> {result.message}
            </div>
            <div className="text-zinc-500">
              request_id: {result.request_id} · status:{' '}
              <a
                href={`/api/email/status/${result.request_id}`}
                target="_blank"
                rel="noopener"
                className="text-emerald-400 underline underline-offset-2"
              >
                GET /api/email/status/{result.request_id}
              </a>
            </div>
            {result.variables_applied.length > 0 && (
              <div className="text-zinc-500">
                variables applied: {result.variables_applied.map((v) => `$${v}$`).join(', ')}
              </div>
            )}
            {result.upstream_notes && result.upstream_notes.length > 0 && (
              <div className="text-zinc-500">MCPEmails notes: {result.upstream_notes.join(' · ')}</div>
            )}
            {result.upstream_message_id && (
              <div className="truncate text-zinc-500">upstream message id: {result.upstream_message_id}</div>
            )}
          </div>
        )}
      </div>
    </div>
  )
}

// ─────────────────────────────────────────────────────────────────────────────
// Templates panel — one structure, different variables per request
// ─────────────────────────────────────────────────────────────────────────────

function TemplatesPanel({ onChanged }: { onChanged: () => void }) {
  const api = useApi()
  const { data } = useQuery({
    queryKey: ['email-templates'],
    queryFn: () => api<{ templates: TemplateView[] }>('/api/email/templates'),
  })
  const templates = data?.templates ?? []

  const [name, setName] = useState('')
  const [subject, setSubject] = useState('')
  const [body, setBody] = useState('')
  const [saving, setSaving] = useState(false)
  const [deleting, setDeleting] = useState<string | null>(null)

  async function save() {
    if (!name.trim() || !subject.trim() || !body.trim()) {
      toast.error('Template name, subject and body are all required')
      return
    }
    setSaving(true)
    try {
      await api('/api/email/templates', {
        method: 'POST',
        body: JSON.stringify({ name: name.trim(), subject, body }),
      })
      toast.success(`Template "${name.trim()}" saved`)
      setName('')
      setSubject('')
      setBody('')
      onChanged()
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Save failed')
    } finally {
      setSaving(false)
    }
  }

  async function remove(tplName: string) {
    if (!confirm(`Delete template "${tplName}"?`)) return
    setDeleting(tplName)
    try {
      await api(`/api/email/templates/${encodeURIComponent(tplName)}`, { method: 'DELETE' })
      toast.success(`Template "${tplName}" deleted`)
      onChanged()
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Delete failed')
    } finally {
      setDeleting(null)
    }
  }

  return (
    <div className="panel">
      <PanelHeader
        title={
          <span className="flex items-center gap-2">
            <FileText className="size-3.5 text-zinc-500" /> Templates
          </span>
        }
        meta={<span className="font-mono">{templates.length} / 50</span>}
      />
      <div className="px-4 py-3">
        <p className="text-[11px] leading-relaxed text-zinc-500">
          Keep one email structure, vary the variables per request —{' '}
          <code className="font-mono text-[11px]">POST /api/email/template/send {'{ "template": "welcome", "variables": {…} }'}</code>.
          Templates are stored in your account; nothing is rebuilt on send.
        </p>
      </div>

      {templates.length > 0 && (
        <div className="space-y-2 border-y border-zinc-800/60 px-4 py-3">
          {templates.map((tpl) => (
            <div key={tpl.name} className="rounded-md border border-zinc-800 bg-[#0c0c0f] px-3 py-2.5">
              <div className="flex flex-wrap items-center gap-2">
                <span className="font-mono text-[12px] font-medium text-emerald-400">{tpl.name}</span>
                {tpl.variables.map((v) => (
                  <span key={v} className="rounded border border-emerald-400/25 bg-emerald-400/10 px-1.5 py-px font-mono text-[9px] text-emerald-400">
                    ${v}$
                  </span>
                ))}
                <div className="ml-auto flex items-center gap-1">
                  <Button
                    size="sm"
                    variant="ghost"
                    className="h-7 px-2 text-[11px] text-zinc-500 hover:text-zinc-200"
                    onClick={() => {
                      setName(tpl.name)
                      setSubject(tpl.subject)
                      setBody(tpl.body)
                    }}
                  >
                    Edit
                  </Button>
                  <Button
                    size="sm"
                    variant="ghost"
                    className="h-7 px-2 text-[11px] text-zinc-500 hover:text-red-400"
                    onClick={() => void remove(tpl.name)}
                    disabled={deleting === tpl.name}
                  >
                    {deleting === tpl.name ? <Loader2 className="size-3.5 animate-spin" /> : <Trash2 className="size-3.5" />}
                  </Button>
                </div>
              </div>
              <div className="mt-1 truncate font-mono text-[11px] text-zinc-600">{tpl.subject}</div>
            </div>
          ))}
        </div>
      )}

      <div className="space-y-3 px-4 py-3">
        <div className="grid gap-3 sm:grid-cols-2">
          <div className="space-y-1.5">
            <Label htmlFor="tpl-name" className={labelCls}>Template name</Label>
            <Input
              id="tpl-name"
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="welcome"
              className={`font-mono ${inputCls}`}
              spellCheck={false}
            />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="tpl-subject" className={labelCls}>Subject</Label>
            <Input
              id="tpl-subject"
              value={subject}
              onChange={(e) => setSubject(e.target.value)}
              placeholder="Welcome, $NAME$"
              className={inputCls}
            />
          </div>
        </div>
        <div className="space-y-1.5">
          <Label htmlFor="tpl-body" className={labelCls}>
            Body <span className="normal-case text-zinc-600">(plain text)</span>
          </Label>
          <Textarea
            id="tpl-body"
            value={body}
            onChange={(e) => setBody(e.target.value)}
            placeholder={'Hello $NAME$,\n\nWelcome to $PRODUCT$. Your code is $OTP$.'}
            className="min-h-20 border-zinc-800 bg-[#0c0c0f] font-mono text-[12px] text-zinc-200 placeholder:text-zinc-600 focus:border-emerald-400/40"
          />
        </div>
        <Button size="sm" onClick={() => void save()} disabled={saving} className="h-8 bg-emerald-500 text-[13px] text-emerald-950 hover:bg-emerald-400">
          {saving ? <Loader2 className="size-4 animate-spin" /> : <Plus className="size-4" />} Save template
        </Button>
      </div>
    </div>
  )
}

// ─────────────────────────────────────────────────────────────────────────────
// Recent sends — metadata-only activity (request IDs, latency, status)
// ─────────────────────────────────────────────────────────────────────────────

function RecentSendsPanel() {
  const api = useApi()
  const { data } = useQuery({
    queryKey: ['email-requests'],
    queryFn: () => api<{ requests: RecentRequest[] }>('/api/email/requests'),
  })
  const requests = data?.requests ?? []
  if (requests.length === 0) return null

  return (
    <div className="panel">
      <PanelHeader
        title={
          <span className="flex items-center gap-2">
            <Clock className="size-3.5 text-zinc-500" /> Recent sends
          </span>
        }
        meta={<span className="font-mono">metadata only — never email content</span>}
      />
      <div className="max-h-72 space-y-2 overflow-y-auto scroll-slim px-4 py-3">
        {requests.slice(0, 20).map((r) => (
          <div
            key={r.request_id}
            className="flex flex-wrap items-center gap-3 rounded-md border border-zinc-800 bg-[#0c0c0f] px-3 py-2 font-mono text-[11px]"
          >
            <span
              className={`inline-flex items-center gap-1 font-medium ${
                r.status === 'sent' ? 'text-emerald-400' : 'text-red-400'
              }`}
            >
              {r.status === 'sent' ? <CheckCircle2 className="size-3" /> : <AlertTriangle className="size-3" />}
              {r.status}
            </span>
            <span className="truncate text-zinc-500">{r.request_id}</span>
            <span className="text-zinc-600">{r.credential}</span>
            <span className="ml-auto text-zinc-600">{new Date(r.ts).toLocaleString()}</span>
            <span className="text-zinc-600">{r.latency_ms}ms</span>
            {r.error_code && (
              <span className="rounded border border-red-400/25 bg-red-400/10 px-1.5 py-px text-[9px] text-red-400">{r.error_code}</span>
            )}
          </div>
        ))}
      </div>
    </div>
  )
}

// ─────────────────────────────────────────────────────────────────────────────
// API reference panel — curl examples (masked platform key)
// ─────────────────────────────────────────────────────────────────────────────

function ApiReferencePanel() {
  const apiKey = useOnyxBase((s) => s.apiKey)
  const maskedKey = apiKey && apiKey.length > 16 ? `${apiKey.slice(0, 12)}…${apiKey.slice(-4)}` : apiKey ?? 'kv_live_…'
  const origin = typeof window !== 'undefined' ? window.location.origin : 'https://onyxbase-phi.vercel.app'
  const [copied, setCopied] = useState<string | null>(null)

  async function copy(text: string, which: string) {
    await navigator.clipboard.writeText(text)
    setCopied(which)
    setTimeout(() => setCopied(null), 1500)
  }

  const connectCurl = `# 1. Connect YOUR MCPEmail key as a named credential (one-time)
curl -X POST ${origin}/api/credentials/connect \\
  -H "Authorization: Bearer ${maskedKey}" \\
  -H "Content-Type: application/json" \\
  -d '{"name":"personal_email","apiKey":"mcpe_YOUR_KEY"}'`

  const sendCurl = `# 2. Send any automated email — reference the credential BY NAME
curl -X POST ${origin}/api/email/send \\
  -H "Authorization: Bearer ${maskedKey}" \\
  -H "Content-Type: application/json" \\
  -d '{"credential":"personal_email",
       "to":"user@example.com",
       "subject":"Welcome $NAME$",
       "body":"Hello $NAME$, your code is $OTP$.",
       "variables":{"NAME":"Akshay","OTP":"483921"}}'`

  const templateCurl = `# 3. Or use a stored template (structure saved once)
curl -X POST ${origin}/api/email/template/send \\
  -H "Authorization: Bearer ${maskedKey}" \\
  -H "Content-Type: application/json" \\
  -d '{"credential":"personal_email","template":"welcome",
       "to":"user@example.com","variables":{"NAME":"Akshay","OTP":"483921"}}'`

  const statusCurl = `# 4. Check a request by ID (metadata only)
curl ${origin}/api/email/status/req_xxxxxxxx \\
  -H "Authorization: Bearer ${maskedKey}"`

  return (
    <div className="panel">
      <PanelHeader
        title={
          <span className="flex items-center gap-2">
            <Code2 className="size-3.5 text-zinc-500" /> API reference
          </span>
        }
        actions={
          <a href="/docs#email" target="_blank" rel="noopener" className="font-mono text-[11px] text-emerald-400 underline underline-offset-2">
            Full docs (public) →
          </a>
        }
      />
      <div className="space-y-3 px-4 py-3">
        <CodeBlock title="POST /api/credentials/connect" description="One-time setup: store YOUR mcpe_* key under a name. Response returns the masked key only." code={connectCurl} copied={copied === 'connect'} onCopy={() => void copy(connectCurl, 'connect')} />
        <CodeBlock title="POST /api/email/send" description="Generic send with $VAR_NAME$ variables. Auth = platform key; MCPEmail hop uses your named credential." code={sendCurl} copied={copied === 'send'} onCopy={() => void copy(sendCurl, 'send')} />
        <CodeBlock title="POST /api/email/template/send" description="Send with a stored template by name — variables per request, template never rebuilt." code={templateCurl} copied={copied === 'template'} onCopy={() => void copy(templateCurl, 'template')} />
        <CodeBlock title="GET /api/email/status/:requestId" description="Status tracking by request ID — never exposes credentials or content." code={statusCurl} copied={copied === 'status'} onCopy={() => void copy(statusCurl, 'status')} />

        <div className="rounded-md border border-zinc-800 bg-[#0c0c0f] p-3 font-mono text-[11px] leading-relaxed text-zinc-500">
          <div className="mb-1 font-medium text-zinc-300">Key rules</div>
          <ul className="list-disc space-y-1 pl-4">
            <li><code className="font-mono">Authorization: Bearer kv_live_…</code> is the <strong className="text-zinc-300">platform key</strong> — it authenticates you to this API and is never forwarded to MCPEmail.</li>
            <li>The <strong className="text-zinc-300">MCPEmail key</strong> is resolved by <code className="font-mono">credential</code> name from your private store and used only for the MCPEmail hop.</li>
            <li>Unknown <code className="font-mono">$VARIABLE$</code> → 400 <code className="font-mono">missing_variable</code> (send aborted, never half-rendered).</li>
            <li>Missing credential → 404 <code className="font-mono">credential_not_found</code>. There is NO project-wide fallback — the system fails closed.</li>
          </ul>
        </div>
      </div>
    </div>
  )
}

function CodeBlock({
  title,
  description,
  code,
  copied,
  onCopy,
}: {
  title: string
  description: string
  code: string
  copied: boolean
  onCopy: () => void
}) {
  return (
    <div className="overflow-hidden rounded-md border border-zinc-800 bg-[#0c0c0f]">
      <div className="flex items-center justify-between gap-3 border-b border-zinc-800 px-3 py-2">
        <div className="min-w-0">
          <div className="truncate font-mono text-[12px] text-emerald-400">{title}</div>
          <div className="mt-0.5 text-[11px] text-zinc-600">{description}</div>
        </div>
        <Button
          size="sm"
          variant="ghost"
          onClick={onCopy}
          className="h-6 shrink-0 px-2 text-[11px] text-zinc-500 hover:text-zinc-200"
        >
          {copied ? <CheckCircle2 className="size-3" /> : <Copy className="size-3" />}
          {copied ? 'Copied' : 'Copy'}
        </Button>
      </div>
      <pre className="overflow-x-auto whitespace-pre px-3 py-2.5 font-mono text-[11px] leading-relaxed text-zinc-300">
        {code}
      </pre>
    </div>
  )
}
