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
import { TelegramAccountPanel } from './telegram-account'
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
              'h-7 min-w-0 flex-auto truncate rounded-[4px] px-1 text-[12px] font-medium transition-colors sm:flex-none sm:px-3',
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
  latencyMs?: number
  error?: string
}

interface StatusResponse {
  telegram: TelegramStatus
  maxFileUploadBytes: number
}

function GeneralTab() {
  const api = useApi()
  const user = useOnyxBase((s) => s.user)
  const apiKey = useOnyxBase((s) => s.apiKey)
  const clearSession = useOnyxBase((s) => s.clearSession)

  const { data: stats } = useQuery({
    queryKey: ['stats'],
    queryFn: () => api<StatsView>('/api/dashboard/stats'),
  })
  const { data: statusData } = useQuery({
    queryKey: ['telegram-status'],
    queryFn: () => api<StatusResponse>('/api/dashboard/status'),
    refetchInterval: 30000,
  })
  const telegram = statusData?.telegram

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
              </span>
            ) : (
              <span className="font-mono text-[11px] text-zinc-600">checking…</span>
            )
          }
        />
        <div className="grid gap-3 px-4 py-3 sm:grid-cols-2">
          <Field label="Engine" value={<span className="font-mono text-[12px] text-zinc-300">Saved Messages KV (MTProto)</span>} />
          <Field label="Records" value={<span className="font-mono text-[12px] tabular text-zinc-300">{stats?.records ?? '—'}</span>} />
          <Field label="Tables" value={<span className="font-mono text-[12px] tabular text-zinc-300">{stats?.collections ?? '—'}</span>} />
          <Field label="Indexed size" value={<span className="font-mono text-[12px] tabular text-zinc-300">{stats ? formatBytes(stats.storageBytes) : '—'}</span>} />
          <Field label="Upload limit" value={<span className="font-mono text-[12px] tabular text-zinc-300">{statusData ? formatBytes(statusData.maxFileUploadBytes) : '—'}</span>} />
        </div>
        <div className="border-t border-zinc-800/60 px-4 py-3 font-mono text-[11px] leading-relaxed text-zinc-500">
          {telegram?.ok === false ? <span className="text-amber-400">Telegram unreachable: {telegram.error}</span> : 'Writes are confirmed by Telegram before the API reports success.'}
        </div>
      </div>

      <TelegramAccountPanel />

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

