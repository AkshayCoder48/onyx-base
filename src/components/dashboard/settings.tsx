'use client'

import { useState } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import {
  CheckCircle2,
  Copy,
  LogOut,
  Loader2,
  Lock,
  MessageCircle,
  Save,
  ShieldCheck,
  Terminal,
  Trash2,
  User,
} from 'lucide-react'
import { useApi, type StatsView } from '@/lib/api'
import { useOnyxBase, type SettingsTab } from '@/lib/store'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { PanelHeader, formatBytes, maskKey, StatusDot } from './shared'
import { AccessTab } from './settings-access'
import { IntegrationsTab } from './settings-integrations'
import { DiagnosticsTab } from './settings-diagnostics'
import { toast } from 'sonner'
import { cn } from '@/lib/utils'

/* ═══════════════════════════════════════════════════════════════════════════
   SETTINGS — four internal tabs driven by the store's settingsTab
   (General | Access | Integrations | Diagnostics). The nav items in the
   sidebar set the tab; the shell renders this single view.
     General      → account, session key, Telegram storage backend, app status
     Access       → share tokens + API keys link
     Integrations → email automation (the MCPEmail engine)
     Diagnostics  → health + durable queue (the old system panel)
   ═══════════════════════════════════════════════════════════════════════════ */

const TABS: { id: SettingsTab; label: string }[] = [
  { id: 'general', label: 'General' },
  { id: 'access', label: 'Access' },
  { id: 'integrations', label: 'Integrations' },
  { id: 'diagnostics', label: 'Diagnostics' },
]

export function SettingsView() {
  const tab = useOnyxBase((s) => s.settingsTab)
  const setTab = useOnyxBase((s) => s.setSettingsTab)

  return (
    <div>
      <PageTitle tab={tab} />

      {/* ── Tab strip ── */}
      <div className="mb-3 flex items-center gap-1 rounded-md border border-zinc-800 bg-[#0c0c0f] p-1">
        {TABS.map((t) => (
          <button
            key={t.id}
            onClick={() => setTab(t.id)}
            className={cn(
              'h-7 flex-1 rounded-[4px] px-3 text-[12px] font-medium transition-colors sm:flex-none',
              tab === t.id
                ? 'bg-zinc-800 text-zinc-100'
                : 'text-zinc-500 hover:text-zinc-300',
            )}
            aria-current={tab === t.id ? 'page' : undefined}
          >
            {t.label}
          </button>
        ))}
      </div>

      {/* ── Tab content (plain 150ms fade on switch) ── */}
      <div key={tab} className="view-fade">
        {tab === 'general' && <GeneralTab />}
        {tab === 'access' && <AccessTab />}
        {tab === 'integrations' && <IntegrationsTab />}
        {tab === 'diagnostics' && <DiagnosticsTab />}
      </div>
    </div>
  )
}

function PageTitle({ tab }: { tab: SettingsTab }) {
  const titles: Record<SettingsTab, { title: string; description: string }> = {
    general: {
      title: 'Settings · General',
      description: 'Account details, session key, the Telegram storage backend, and service status.',
    },
    access: {
      title: 'Settings · Access',
      description: 'Scoped public share tokens for embedding single keys in public HTML — plus API key management.',
    },
    integrations: {
      title: 'Settings · Integrations',
      description: 'Privacy-first email automation — your MCPEmail key, your Telegram channel, your rules.',
    },
    diagnostics: {
      title: 'Settings · Diagnostics',
      description: 'System health, pending durable writes, failed operations, and sync status.',
    },
  }
  const t = titles[tab]
  return (
    <div className="mb-4">
      <h2 className="text-lg font-semibold tracking-tight text-zinc-100">{t.title}</h2>
      <p className="mt-0.5 text-sm text-zinc-500">{t.description}</p>
    </div>
  )
}

/* ═══════════════════════════════════════════════════════════════════════════
   GENERAL tab
   ═══════════════════════════════════════════════════════════════════════════ */

interface TelegramStatus {
  ok: boolean
  botName?: string | null
  chatId?: string | null
  chatType?: string | null
  error?: string | null
}

interface StatusResponse {
  telegram: TelegramStatus
  customConfig: {
    chatId: string
    label: string | null
    hasCustomBotToken: boolean
    botApiBaseUrl: string | null
    updatedAt: string
  } | null
  envChatIdMasked: string
  envChatIdConfigured: boolean
  envBotConfigured: boolean
  botApiBackend: string
  usingLocalBotApi: boolean
  maxFileUploadBytes: number
  envBotApiUrl: string
}

function GeneralTab() {
  const api = useApi()
  const qc = useQueryClient()
  const user = useOnyxBase((s) => s.user)
  const apiKey = useOnyxBase((s) => s.apiKey)
  const clearSession = useOnyxBase((s) => s.clearSession)

  const { data: stats } = useQuery({
    queryKey: ['stats'],
    queryFn: () => api<StatsView>('/api/dashboard/stats'),
  })
  const { data: statusData, refetch: refetchStatus } = useQuery({
    queryKey: ['telegram-status'],
    queryFn: () => api<StatusResponse>('/api/dashboard/status'),
    refetchInterval: 30000,
  })
  const telegram = statusData?.telegram
  const customConfig = statusData?.customConfig

  async function copyKey() {
    if (!apiKey) return
    await navigator.clipboard.writeText(apiKey)
    toast.success('API key copied')
  }

  async function copyUserId() {
    if (!user?.userId) return
    await navigator.clipboard.writeText(user.userId)
    toast.success('User ID copied')
  }

  function logout() {
    clearSession()
    toast.success('Signed out')
  }

  return (
    <div className="max-w-3xl space-y-3">
      {/* ── Account ── */}
      <div className="panel">
        <PanelHeader
          title={
            <span className="flex items-center gap-2">
              <User className="size-3.5 text-zinc-500" /> Account
            </span>
          }
          meta={<span className="font-mono">{user?.plan ?? 'unlimited'}</span>}
        />
        <div className="grid gap-3 px-4 py-3 sm:grid-cols-2">
          <Field
            label="User ID"
            value={
              <button onClick={() => void copyUserId()} className="group inline-flex items-center gap-1.5" title="Copy user ID">
                <code className="font-mono text-[12px] text-zinc-300">{user?.userId ?? '—'}</code>
                <Copy className="size-3 text-zinc-600 group-hover:text-emerald-400" />
              </button>
            }
          />
          <Field label="Name" value={<span className="text-[13px] text-zinc-200">{user?.name || '—'}</span>} />
          <Field label="Plan" value={<span className="font-mono text-[12px] text-emerald-400">unlimited · free</span>} />
          <Field
            label="Member since"
            value={<span className="font-mono text-[12px] text-zinc-300">{user?.createdAt ? new Date(user.createdAt).toLocaleDateString() : '—'}</span>}
          />
        </div>
      </div>

      {/* ── Session key ── */}
      <div className="panel">
        <PanelHeader
          title={
            <span className="flex items-center gap-2">
              <Terminal className="size-3.5 text-zinc-500" /> Session key
            </span>
          }
          meta={<span className="font-mono">{user?.apiKeyName ?? 'session'}</span>}
        />
        <div className="px-4 py-3">
          <div className="flex items-center gap-2">
            <code className="min-w-0 flex-1 break-all rounded-md border border-zinc-800 bg-[#0c0c0f] px-3 py-2 font-mono text-[12px] text-zinc-300">
              {maskKey(apiKey ?? '')}
            </code>
            <Button variant="outline" size="sm" onClick={() => void copyKey()} className="h-8 shrink-0 border-zinc-800 bg-transparent text-zinc-300 hover:bg-zinc-800/40">
              <Copy className="size-3.5" /> Copy
            </Button>
          </div>
          <p className="mt-2 text-[11px] text-zinc-600">
            This is the key used to authenticate this dashboard session. Manage all keys in the Developer → API Keys
            view.
          </p>
        </div>
      </div>

      {/* ── Storage backend + Telegram ping ── */}
      <div className="panel">
        <PanelHeader
          title={
            <span className="flex items-center gap-2">
              <CheckCircle2 className="size-3.5 text-zinc-500" /> Storage backend
            </span>
          }
          meta={
            telegram ? (
              <span className="flex items-center gap-1.5">
                <StatusDot status={telegram.ok ? 'healthy' : 'degraded'} />
                <span className="font-mono text-[11px]">{telegram.ok ? 'connected' : 'unreachable'}</span>
                {telegram.botName && <span className="font-mono text-[10px] text-zinc-500">@{telegram.botName}</span>}
              </span>
            ) : (
              <span className="font-mono text-[11px] text-zinc-600">checking…</span>
            )
          }
        />
        <div className="grid gap-3 px-4 py-3 sm:grid-cols-2">
          <Field label="Engine" value={<span className="font-mono text-[12px] text-zinc-300">Telegram (LSM v7)</span>} />
          <Field label="Bot API backend" value={<span className="font-mono text-[12px] text-zinc-300">{statusData?.botApiBackend ?? '—'}</span>} />
          <Field label="Records" value={<span className="font-mono text-[12px] tabular text-zinc-300">{stats?.records ?? '—'}</span>} />
          <Field label="Collections" value={<span className="font-mono text-[12px] tabular text-zinc-300">{stats?.collections ?? '—'}</span>} />
          <Field label="Indexed size" value={<span className="font-mono text-[12px] tabular text-zinc-300">{stats ? formatBytes(stats.storageBytes) : '—'}</span>} />
          <Field label="Upload limit" value={<span className="font-mono text-[12px] tabular text-zinc-300">{statusData ? formatBytes(statusData.maxFileUploadBytes) : '—'}</span>} />
        </div>
        <div className="border-t border-zinc-800/60 px-4 py-3">
          {telegram?.ok ? (
            <p className="font-mono text-[11px] leading-relaxed text-zinc-500">
              Chat <code className="text-zinc-300">{telegram.chatId ?? '—'}</code> ({telegram.chatType ?? '—'}) reachable
              via {statusData?.botApiBackend ?? 'cloud Bot API'}. Every write mirrors a structured backup message.
            </p>
          ) : (
            <div className="space-y-1.5 font-mono text-[11px] leading-relaxed text-zinc-500">
              <p className="text-amber-400">
                Bot can&apos;t reach chat <span className="text-zinc-300">{telegram?.chatId ?? '—'}</span>
                {telegram?.error ? `: ${telegram.error}` : '.'}
              </p>
              <p>Set your own chat ID in the Telegram config below, or ask the bot admin to add the bot to your channel.</p>
            </div>
          )}
        </div>
      </div>

      {/* ── Telegram config (custom chat ID / bot token / local Bot API URL) ── */}
      <TelegramConfigCard
        customConfig={customConfig ?? null}
        envChatIdMasked={statusData?.envChatIdMasked ?? ''}
        envBotConfigured={statusData?.envBotConfigured ?? false}
        envBotApiUrl={statusData?.envBotApiUrl ?? ''}
        usingLocalBotApi={statusData?.usingLocalBotApi ?? false}
        telegramOk={telegram?.ok ?? false}
        onSaved={() => {
          void refetchStatus()
          qc.invalidateQueries({ queryKey: ['telegram-status'] })
        }}
      />

      {/* ── CLI setup ── */}
      <div className="panel">
        <PanelHeader
          title={
            <span className="flex items-center gap-2">
              <Terminal className="size-3.5 text-zinc-500" /> CLI setup
            </span>
          }
        />
        <div className="px-4 py-3">
          <p className="mb-2 text-[11px] text-zinc-500">Install the CLI and log in from your terminal:</p>
          <pre className="overflow-x-auto rounded-md border border-zinc-800 bg-[#0c0c0f] p-3 font-mono text-[11px] leading-relaxed text-zinc-300">
{`# install
$ npm i -g onyx-base

# authenticate (point at this hosted server)
$ onyx login --server ${typeof window !== 'undefined' ? window.location.origin : 'https://your-onyx.example.com'} --key ${apiKey?.slice(0, 16) ?? 'kv_live_xxx'}…

# start managing data
$ onyx set coins 500
$ onyx get coins
$ onyx list
$ onyx export`}
          </pre>
          <p className="mt-2 text-[11px] text-zinc-600">
            Your API key authenticates both the dashboard and the CLI. Copy it from the session key panel above.
          </p>
        </div>
      </div>

      {/* ── Session (sign out) ── */}
      <div className="panel border-red-400/20">
        <div className="flex flex-wrap items-center gap-3 px-4 py-3">
          <div className="min-w-0 flex-1">
            <h3 className="text-[13px] font-medium text-red-400">Sign out</h3>
            <p className="mt-0.5 text-[11px] text-zinc-500">
              Sign out of this dashboard. Your data and API keys are not affected.
            </p>
          </div>
          <Button
            variant="outline"
            size="sm"
            onClick={logout}
            className="h-8 border-red-400/30 bg-transparent text-red-400 hover:bg-red-500/10"
          >
            <LogOut className="size-3.5" /> Sign out
          </Button>
        </div>
      </div>
    </div>
  )
}

function Field({ label, value }: { label: string; value: React.ReactNode }) {
  return (
    <div className="panel-sub px-3 py-2">
      <div className="text-[10px] uppercase tracking-wider text-zinc-500">{label}</div>
      <div className="mt-1">{value}</div>
    </div>
  )
}

/* ─────────────────────────────────────────────────────────────────────────────
   Telegram config card — lets the user set their OWN chat ID (and optional
   own bot token / local Bot API server URL) without ever seeing the stored
   secret again. PUT /api/dashboard/telegram-config with live validation;
   DELETE reverts to server defaults. The bot token is the secret; the chat ID
   is just a destination. The raw chat ID is never returned by the API (only
   masked), so the input starts EMPTY and is sent only when the user types one.
   ───────────────────────────────────────────────────────────────────────────── */

function TelegramConfigCard({
  customConfig,
  envChatIdMasked,
  envBotConfigured,
  envBotApiUrl,
  usingLocalBotApi,
  telegramOk,
  onSaved,
}: {
  customConfig: {
    chatId: string
    label: string | null
    hasCustomBotToken: boolean
    botApiBaseUrl: string | null
    updatedAt: string
  } | null
  envChatIdMasked: string
  envBotConfigured: boolean
  envBotApiUrl: string
  usingLocalBotApi: boolean
  telegramOk: boolean
  onSaved: () => void
}) {
  const api = useApi()
  const [chatId, setChatId] = useState('')
  const [label, setLabel] = useState(customConfig?.label ?? '')
  const [botToken, setBotToken] = useState('')
  const [botApiUrl, setBotApiUrl] = useState(customConfig?.botApiBaseUrl ?? '')
  const [showBotToken, setShowBotToken] = useState(false)
  const [saving, setSaving] = useState(false)
  const [clearing, setClearing] = useState(false)
  const [clearingToken, setClearingToken] = useState(false)
  const hasCustomBotToken = customConfig?.hasCustomBotToken ?? false

  // Sync label/url when the server data first loads (render-time adjust).
  const [prevConfig, setPrevConfig] = useState(customConfig)
  if (customConfig !== prevConfig) {
    setPrevConfig(customConfig)
    if (customConfig) {
      setLabel(customConfig.label ?? '')
      setBotApiUrl(customConfig.botApiBaseUrl ?? '')
    }
  }

  async function save() {
    const trimmed = chatId.trim()
    if (trimmed && !/^-?\d+$/.test(trimmed)) {
      toast.error('Chat ID must be numeric (e.g. -1001234567890)')
      return
    }
    if (!trimmed && !customConfig && !envChatIdMasked) {
      toast.error('Chat ID is required')
      return
    }
    setSaving(true)
    try {
      const body: Record<string, unknown> = {}
      if (trimmed) body.chatId = trimmed
      if (label.trim()) body.label = label.trim()
      // Only send botToken if the user typed something (don't overwrite
      // existing on chat-ID-only saves).
      const trimmedToken = botToken.trim()
      if (trimmedToken) body.botToken = trimmedToken
      const trimmedUrl = botApiUrl.trim()
      if (trimmedUrl) body.botApiBaseUrl = trimmedUrl
      await api('/api/dashboard/telegram-config', {
        method: 'PUT',
        body: JSON.stringify(body),
      })
      toast.success(
        trimmedToken
          ? 'Telegram config saved — bot token verified'
          : trimmedUrl
            ? 'Telegram config saved — local Bot API URL verified'
            : 'Telegram chat ID saved — connection verified',
      )
      setBotToken('') // clear the token field after save
      onSaved()
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Save failed')
    } finally {
      setSaving(false)
    }
  }

  async function clearCustom() {
    setClearing(true)
    try {
      await api('/api/dashboard/telegram-config', { method: 'DELETE' })
      toast.success('Reverted to server defaults')
      setChatId('')
      setLabel('')
      setBotToken('')
      setBotApiUrl('')
      onSaved()
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Clear failed')
    } finally {
      setClearing(false)
    }
  }

  async function clearBotTokenOnly() {
    setClearingToken(true)
    try {
      await api('/api/dashboard/telegram-config', {
        method: 'PUT',
        body: JSON.stringify({ clearBotToken: true }),
      })
      toast.success('Custom bot token cleared — using server default')
      onSaved()
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Clear failed')
    } finally {
      setClearingToken(false)
    }
  }

  const inputCls =
    'h-8 border-zinc-800 bg-[#0c0c0f] font-mono text-[13px] text-zinc-200 placeholder:text-zinc-600 focus:border-emerald-400/40'
  const labelCls = 'text-[11px] font-medium uppercase tracking-wider text-zinc-500'

  return (
    <div className="panel">
      <PanelHeader
        title={
          <span className="flex items-center gap-2">
            <MessageCircle className="size-3.5 text-zinc-500" /> Telegram storage config
          </span>
        }
        meta={
          customConfig ? (
            <span className="rounded border border-emerald-400/25 bg-emerald-400/10 px-1.5 py-px font-mono text-[9px] uppercase text-emerald-400">custom</span>
          ) : (
            <span className="rounded border border-zinc-800 px-1.5 py-px font-mono text-[9px] uppercase text-zinc-500">server default</span>
          )
        }
      />

      {/* Security note */}
      <div className="border-b border-zinc-800/60 px-4 py-3">
        <div className="flex items-start gap-2.5">
          <ShieldCheck className="mt-0.5 size-3.5 shrink-0 text-emerald-400" />
          <p className="text-[11px] leading-relaxed text-zinc-400">
            <strong className="text-zinc-200">Chat ID</strong> is required — it tells the bot <em>where</em> to send
            messages. <strong className="text-zinc-200">Bot token</strong> is optional — provide your own to use your
            own bot instead of the server default. A <strong className="text-zinc-200">local Bot API URL</strong> raises
            the file upload limit from 50 MB to 2 GB. The token is stored server-side only and never returned to the
            browser after saving.
          </p>
        </div>
      </div>

      {/* Current effective config */}
      <div className="grid gap-2 px-4 py-3 sm:grid-cols-2">
        <div className="panel-sub px-3 py-2">
          <div className="mb-1 text-[10px] uppercase tracking-wider text-zinc-600">Effective chat ID</div>
          <code className="break-all font-mono text-[12px] text-emerald-400">
            {customConfig?.chatId || envChatIdMasked || '— (not configured)'}
          </code>
        </div>
        <div className="panel-sub px-3 py-2">
          <div className="mb-1 text-[10px] uppercase tracking-wider text-zinc-600">Bot API</div>
          <span className="font-mono text-[12px] text-zinc-300">
            {customConfig?.botApiBaseUrl || envBotApiUrl || 'cloud (api.telegram.org)'}
            {usingLocalBotApi && <span className="ml-1.5 text-emerald-400">· local · 2 GB uploads</span>}
          </span>
        </div>
        <div className="panel-sub px-3 py-2 sm:col-span-2">
          <div className="mb-1 text-[10px] uppercase tracking-wider text-zinc-600">Bot token</div>
          <span className="text-[12px] text-zinc-300">
            {hasCustomBotToken ? (
              <span className="font-medium text-emerald-400">Your custom bot token is set</span>
            ) : envBotConfigured ? (
              'Server env default'
            ) : (
              <span className="text-red-400">Not configured — provide your own below</span>
            )}
          </span>
        </div>
      </div>

      {/* Input form */}
      <div className="space-y-3 border-t border-zinc-800/60 px-4 py-3">
        <div className="space-y-1.5">
          <Label htmlFor="tg-chat-id" className={labelCls}>
            Your Telegram chat ID
          </Label>
          <Input
            id="tg-chat-id"
            value={chatId}
            onChange={(e) => setChatId(e.target.value)}
            placeholder={customConfig?.chatId || envChatIdMasked || '-1001234567890'}
            className={inputCls}
          />
          <p className="text-[11px] leading-relaxed text-zinc-600">
            Leave empty to keep the current chat ID ({customConfig?.chatId || envChatIdMasked || 'not set'}).
            Channel/supergroup IDs start with <code className="font-mono">-100</code>; private chat IDs are positive
            numbers. Forward a message from your chat to <code className="font-mono">@userinfobot</code> to find it.
          </p>
        </div>
        <div className="space-y-1.5">
          <Label htmlFor="tg-label" className={labelCls}>
            Label <span className="normal-case text-zinc-600">(optional)</span>
          </Label>
          <Input
            id="tg-label"
            value={label}
            onChange={(e) => setLabel(e.target.value)}
            placeholder="My backup channel"
            className="h-8 border-zinc-800 bg-[#0c0c0f] text-[13px] text-zinc-200 placeholder:text-zinc-600 focus:border-emerald-400/40"
          />
        </div>
        <div className="space-y-1.5">
          <Label htmlFor="tg-bot-token" className={`flex items-center gap-1.5 ${labelCls}`}>
            <Lock className="size-3" /> Bot token <span className="normal-case text-zinc-600">(optional — use your own bot)</span>
            {hasCustomBotToken && (
              <span className="ml-auto rounded border border-emerald-400/25 bg-emerald-400/10 px-1.5 py-px font-mono text-[9px] text-emerald-400">custom</span>
            )}
          </Label>
          <div className="relative">
            <Input
              id="tg-bot-token"
              type={showBotToken ? 'text' : 'password'}
              value={botToken}
              onChange={(e) => setBotToken(e.target.value)}
              placeholder={hasCustomBotToken ? '•••••••• (saved — type to replace)' : '123456789:ABCdef...'}
              className={`pr-16 ${inputCls}`}
              autoComplete="off"
            />
            <Button
              type="button"
              size="sm"
              variant="ghost"
              className="absolute right-1.5 top-1/2 h-6 -translate-y-1/2 px-2 text-[11px] text-zinc-500"
              onClick={() => setShowBotToken((v) => !v)}
            >
              {showBotToken ? 'Hide' : 'Show'}
            </Button>
          </div>
          <p className="text-[11px] leading-relaxed text-zinc-600">
            Create a bot with <code className="font-mono">@BotFather</code> on Telegram, then paste its token here.
            Your writes will use this bot instead of the server default. Leave blank to keep the existing token.
          </p>
          {hasCustomBotToken && (
            <Button
              type="button"
              size="sm"
              variant="ghost"
              onClick={() => void clearBotTokenOnly()}
              disabled={clearingToken}
              className="h-6 px-2 text-[11px] text-zinc-500 hover:text-red-400"
            >
              {clearingToken ? <Loader2 className="size-3 animate-spin" /> : <Trash2 className="size-3" />}
              Clear custom bot token
            </Button>
          )}
        </div>
        <div className="space-y-1.5">
          <Label htmlFor="tg-bot-api-url" className={labelCls}>
            Local Bot API URL <span className="normal-case text-zinc-600">(optional — 2 GB uploads)</span>
          </Label>
          <Input
            id="tg-bot-api-url"
            value={botApiUrl}
            onChange={(e) => setBotApiUrl(e.target.value)}
            placeholder="http://localhost:8081  (self-hosted telegram-bot-api)"
            className={inputCls}
            spellCheck={false}
          />
          <p className="text-[11px] leading-relaxed text-zinc-600">
            Run a{' '}
            <a
              href="https://github.com/tdlib/telegram-bot-api"
              target="_blank"
              rel="noopener noreferrer"
              className="text-emerald-400 underline underline-offset-2"
            >
              local Bot API server
            </a>{' '}
            and point this config at it to raise the per-file upload limit to 2 GB (and downloads over 20 MB). Leave
            blank to keep the current value.
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2 pt-1">
          <Button
            size="sm"
            onClick={() => void save()}
            disabled={saving}
            className="h-8 bg-emerald-500 text-[13px] text-emerald-950 hover:bg-emerald-400"
          >
            {saving ? <Loader2 className="size-4 animate-spin" /> : <Save className="size-4" />}
            Save & verify
          </Button>
          {customConfig && (
            <Button
              size="sm"
              variant="outline"
              onClick={() => void clearCustom()}
              disabled={clearing}
              className="h-8 border-zinc-800 bg-transparent text-[13px] text-zinc-400 hover:border-red-400/30 hover:bg-red-500/10 hover:text-red-400"
            >
              {clearing ? <Loader2 className="size-4 animate-spin" /> : <Trash2 className="size-4" />}
              Revert to default
            </Button>
          )}
          {telegramOk && (
            <span className="flex items-center gap-1 text-[11px] text-emerald-400">
              <CheckCircle2 className="size-3" /> Connected
            </span>
          )}
        </div>
      </div>
    </div>
  )
}
