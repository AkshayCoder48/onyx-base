'use client'

import { useState } from 'react'
import { Menu, ChevronRight, ChevronDown, LogOut, ArrowUpRight, Repeat, UserPlus, X } from 'lucide-react'
import { Sidebar, NavSheet, findNavItem } from './sidebar'
import { Overview } from './overview'
import { DatabaseView } from './database'
import { CollectionsView } from './collections'
import { KeysView } from './keys'
import { CloudStorageView } from './storage'
import { UsageView } from './storage-usage'
import { ApiKeysView } from './api-keys'
import { ShareTokensView } from './share-tokens'
import { WebhooksView } from './webhooks'
import { LogsView } from './logs'
import { AnalyticsView } from './analytics'
import { PlaygroundView } from './playground'
import { DocsView } from './docs'
import { SettingsView } from './settings'
import { FusionToolsView } from './fusion-tools'
import { KnowledgeView } from './knowledge'
import { AiIntelligenceView } from './ai-intelligence'
import { ErrorBoundary } from '@/components/error-boundary'
import { useOnyxBase } from '@/lib/store'
import { useRealtime } from '@/lib/useRealtime'
import { cn } from '@/lib/utils'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { Switch } from '@/components/ui/switch'
import { AddAccountDialog } from './account-switcher'
import { toast } from 'sonner'

/* ═══════════════════════════════════════════════════════════════════════════
   Dashboard shell — dark database platform layout.
   `h-dvh flex`: 240px sidebar rail (desktop) + main column (top bar h-12 +
   scrollable content). Realtime socket lives here so cache invalidation and
   the connection chip work across every view.
   ═══════════════════════════════════════════════════════════════════════════ */

export function DashboardShell() {
  // Keep the realtime socket + cache invalidation alive for the whole
  // dashboard session (the socket is notification-only; queries refetch).
  useRealtime()

  const view = useOnyxBase((s) => s.activeView)
  const settingsTab = useOnyxBase((s) => s.settingsTab)
  const activeCollection = useOnyxBase((s) => s.activeCollection)
  const realtime = useOnyxBase((s) => s.realtimeConnected)
  const [navOpen, setNavOpen] = useState(false)

  /* Breadcrumb: ONYXBASE / section / view (+ active collection in the
     Data Explorer). */
  const nav = findNavItem(view, settingsTab)
  const section = view === 'overview' ? 'Overview' : (nav?.group ?? '')
  const viewLabel = nav?.item.label ?? 'Overview'

  return (
    <div className="h-dvh flex overflow-hidden bg-background">
      <Sidebar />
      <NavSheet open={navOpen} onOpenChange={setNavOpen} />

      {/* min-h-0/min-w-0 on the flex chain so content can shrink + scroll. */}
      <div className="flex-1 flex flex-col min-w-0 min-h-0">
        {/* ── Top bar ── */}
        <header className="flex h-12 shrink-0 items-center gap-2 border-b border-zinc-800 bg-[#0b0b0e]/95 px-3 sm:px-4 backdrop-blur">
          {/* Mobile nav trigger */}
          <button
            onClick={() => setNavOpen(true)}
            className="grid size-8 shrink-0 place-items-center rounded-md text-zinc-400 hover:bg-zinc-800/40 hover:text-zinc-200 lg:hidden"
            aria-label="Open navigation"
          >
            <Menu className="size-4" />
          </button>

          {/* Breadcrumb */}
          <nav className="flex min-w-0 items-center gap-1.5 text-[13px]" aria-label="Breadcrumb">
            <span className="hidden font-display text-[12px] font-semibold tracking-[0.08em] text-zinc-500 sm:block">
              ONYXBASE
            </span>
            {/* Phones show only the current view; skip a section that just
                repeats it ("Overview › Overview"). */}
            {section && section !== viewLabel && (
              <>
                <ChevronRight className="hidden size-3 shrink-0 text-zinc-600 sm:block" aria-hidden="true" />
                <span className="hidden shrink-0 text-zinc-400 sm:block">{section}</span>
              </>
            )}
            <ChevronRight className="hidden size-3 shrink-0 text-zinc-600 sm:block" aria-hidden="true" />
            <span className="truncate font-medium text-zinc-100">{viewLabel}</span>
            {view === 'database' && (
              <>
                <ChevronRight className="size-3 shrink-0 text-zinc-600 hidden sm:block" aria-hidden="true" />
                <span className="hidden truncate font-mono text-[12px] text-emerald-400 sm:block">
                  {activeCollection}
                </span>
              </>
            )}
          </nav>

          {/* Right cluster: connection chip + user chip */}
          <div className="ml-auto flex shrink-0 items-center gap-2">
            <ConnectionChip connected={realtime} />
            <UserChip />
          </div>
        </header>

        {/* ── Main scroll area ── */}
        <main className="flex-1 min-h-0 overflow-y-auto scroll-slim overscroll-contain">
          <div className="mx-auto max-w-7xl px-4 py-4 lg:px-6 lg:py-6">
            {/* ErrorBoundary per-view so a broken view doesn't take down the
                rest of the dashboard. Plain 150ms fade on view switch. */}
            <div key={view} className="view-fade">
              <ErrorBoundary>
                {view === 'overview' && <Overview />}
                {view === 'database' && <DatabaseView />}
                {view === 'collections' && <CollectionsView />}
                {view === 'keys' && <KeysView />}
                {view === 'storage' && <CloudStorageView />}
                {view === 'storage-usage' && <UsageView />}
                {view === 'tools' && <FusionToolsView />}
                {view === 'knowledge' && <KnowledgeView />}
                {view === 'ai' && <AiIntelligenceView />}
                {view === 'api-keys' && <ApiKeysView />}
                {view === 'share-tokens' && <ShareTokensView />}
                {view === 'webhooks' && <WebhooksView />}
                {view === 'docs' && <DocsView />}
                {view === 'playground' && <PlaygroundView />}
                {view === 'analytics' && <AnalyticsView />}
                {view === 'logs' && <LogsView />}
                {view === 'settings' && <SettingsView />}
              </ErrorBoundary>
            </div>
          </div>
        </main>
      </div>
    </div>
  )
}

/* ── Connection status chip — subtle emerald/zinc indicator ── */
function ConnectionChip({ connected }: { connected: boolean }) {
  return (
    <div
      className="flex h-7 items-center gap-1.5 rounded-md border border-zinc-800 bg-[#101013] px-2 font-mono text-[11px]"
      title={connected ? 'Realtime connected' : 'Realtime offline'}
    >
      <span
        className={cn('size-1.5 rounded-full', connected ? 'bg-emerald-500 pulse-dot' : 'bg-zinc-600')}
        aria-hidden="true"
      />
      <span className={cn('sr-only sm:not-sr-only', connected ? 'text-emerald-400' : 'text-zinc-500')}>
        {connected ? 'connected' : 'offline'}
      </span>
    </div>
  )
}

/* ── User chip + dropdown (session, account switcher, admin toggle, settings, sign out) ── */
function UserChip() {
  const user = useOnyxBase((s) => s.user)
  const accounts = useOnyxBase((s) => s.accounts)
  const switchAccount = useOnyxBase((s) => s.switchAccount)
  const removeAccount = useOnyxBase((s) => s.removeAccount)
  const setView = useOnyxBase((s) => s.setView)
  const setSettingsTab = useOnyxBase((s) => s.setSettingsTab)
  const clearSession = useOnyxBase((s) => s.clearSession)
  const isAdmin = !!useOnyxBase((s) => s.user?.isAdmin)
  const adminMode = useOnyxBase((s) => s.useAdminMode)
  const setAdminMode = useOnyxBase((s) => s.setAdminMode)
  const [addOpen, setAddOpen] = useState(false)

  function signOut() {
    clearSession()
    toast.success('Signed out')
  }

  const initials = (user?.name ?? user?.userId ?? 'kv')
    .split(/[\s@._-]+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((w) => w[0])
    .join('')
    .toUpperCase()

  const others = accounts.filter((a) => a.userId !== user?.userId)

  /* Instant switch: the arrow cycles to the NEXT saved account (round-robin).
     Present exactly when 2+ accounts are registered — the affordance the
     account system calls for. */
  function cycleAccount() {
    if (others.length === 0) return
    const order = accounts.map((a) => a.userId)
    const pos = order.indexOf(user?.userId ?? '')
    const next = order[(pos + 1) % order.length]
    if (next && next !== user?.userId) {
      switchAccount(next)
      toast.success(`Switched to ${next}`)
    }
  }

  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <button
          className="flex h-7 items-center gap-2 rounded-md border border-zinc-800 bg-[#101013] pl-1.5 pr-2 text-zinc-300 transition-colors hover:border-zinc-700 hover:text-zinc-100 focus-ring"
          aria-label="Account menu"
        >
          <span className="grid size-5 shrink-0 place-items-center rounded-[4px] border border-emerald-400/30 bg-emerald-400/10 font-mono text-[9px] font-semibold text-emerald-400">
            {initials || 'KV'}
          </span>
          <span className="hidden max-w-32 truncate text-[12px] sm:block">
            {user?.name ?? user?.userId ?? 'developer'}
          </span>
          {others.length > 0 && (
            <span className="hidden rounded-[4px] border border-zinc-700 bg-zinc-800/60 px-1 font-mono text-[9px] text-zinc-400 sm:block">
              +{others.length}
            </span>
          )}
          <ChevronDown className="size-3 text-zinc-500" />
        </button>
      </DropdownMenuTrigger>
      {/* Switch arrow: 2+ accounts → one tap cycles to the next account. */}
      {others.length > 0 && (
        <button
          onClick={cycleAccount}
          className="flex h-7 items-center gap-1 rounded-md border border-zinc-800 bg-[#101013] px-1.5 text-[11px] font-mono text-emerald-400 transition-colors hover:border-emerald-400/40 hover:text-emerald-300"
          title={`Switch account — next: ${others[0]?.userId}`}
          aria-label="Switch account"
        >
          <Repeat className="size-3" />
          <span className="hidden max-w-24 truncate sm:block">{others[0]?.userId}</span>
        </button>
      )}
      <DropdownMenuContent align="end" className="w-60 border-zinc-800 bg-[#101013]">
        <DropdownMenuLabel className="space-y-0.5">
          <div className="truncate text-[13px] font-medium text-zinc-100">{user?.userId}</div>
          <div className="font-mono text-[11px] text-zinc-500">
            key: {user?.apiKeyName ?? '—'} · plan: {user?.isAdmin ? 'admin · unlimited' : (user?.plan ?? 'unlimited')}
          </div>
        </DropdownMenuLabel>
        <DropdownMenuSeparator className="bg-zinc-800" />
        {/* Multi-account instant switcher — every signed-in account, one tap. */}
        {others.length > 0 && (
          <>
            <DropdownMenuLabel className="font-mono text-[10px] uppercase tracking-wider text-zinc-500">
              Switch account
            </DropdownMenuLabel>
            {others.map((a) => (
              <DropdownMenuItem
                key={a.userId}
                onSelect={() => {
                  switchAccount(a.userId)
                  toast.success(`Switched to ${a.userId}`)
                }}
                className="gap-2 text-zinc-300 focus:bg-zinc-800/60 focus:text-zinc-50"
              >
                <span className="grid size-5 shrink-0 place-items-center rounded-[4px] border border-zinc-700 bg-zinc-800/60 font-mono text-[9px] text-zinc-400">
                  {(a.user?.name ?? a.userId).slice(0, 2).toUpperCase()}
                </span>
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-[12px]">{a.user?.name ?? a.userId}</span>
                  <span className="block truncate font-mono text-[10px] text-zinc-600">{a.userId}</span>
                </span>
                {/* Remove this account from the local selector (the account
                    stays on the server — only this device's saved session is
                    dropped). */}
                <button
                  onClick={(e) => {
                    e.stopPropagation()
                    removeAccount(a.userId)
                    toast.info(`Removed ${a.userId} from this device`)
                  }}
                  className="grid size-5 shrink-0 place-items-center rounded text-zinc-600 hover:bg-zinc-800 hover:text-red-400"
                  aria-label={`Remove ${a.userId} from account list`}
                  title="Remove from this device"
                >
                  <X className="size-3" />
                </button>
              </DropdownMenuItem>
            ))}
            <DropdownMenuSeparator className="bg-zinc-800" />
          </>
        )}
        {/* Add account — always available (the primary option when no second
            account is registered yet). */}
        <DropdownMenuItem
          onSelect={() => setAddOpen(true)}
          className="gap-2 text-emerald-400 focus:bg-emerald-500/10 focus:text-emerald-300"
        >
          <UserPlus className="size-4" /> Add account
        </DropdownMenuItem>
        <DropdownMenuItem
          onSelect={() => {
            setSettingsTab('general')
            setView('settings')
          }}
          className="text-zinc-300 focus:bg-zinc-800/60 focus:text-zinc-50"
        >
          Settings
        </DropdownMenuItem>
        {/* Admin-mode switch — admins can bounce between the operator
            dashboard and the regular developer dashboard. */}
        {isAdmin && (
          <div className="flex items-center justify-between px-2 py-2 text-[13px] text-zinc-300">
            <span className="flex items-center gap-2">
              Admin mode
              <span className="font-mono text-[10px] uppercase tracking-wide text-zinc-600">operator</span>
            </span>
            <Switch
              checked={adminMode}
              onCheckedChange={(v) => setAdminMode(v)}
              aria-label="Toggle admin mode"
            />
          </div>
        )}
        <DropdownMenuSeparator className="bg-zinc-800" />
        <DropdownMenuItem onSelect={signOut} className="text-red-400 focus:bg-red-500/10 focus:text-red-300">
          <LogOut className="size-4" /> Sign out
        </DropdownMenuItem>
      </DropdownMenuContent>
      {/* Add-account dialog (sign in to another account without signing out). */}
      <AddAccountDialog open={addOpen} onOpenChange={setAddOpen} />
    </DropdownMenu>
  )
}

/** Page header used by each section. */
export function PageHeader({
  title,
  description,
  actions,
}: {
  title: string
  description?: string
  actions?: React.ReactNode
}) {
  return (
    <div className="mb-3 flex flex-col gap-2 sm:mb-5 sm:gap-3 sm:flex-row sm:items-end sm:justify-between">
      <div className="min-w-0 space-y-0.5 sm:space-y-1">
        {/* Compact text-lg heading — Inter, not display font. */}
        {/* The top bar already names the view on phones. */}
        <h2 className="sr-only text-lg font-semibold tracking-tight break-words text-zinc-100 sm:not-sr-only">{title}</h2>
        {description && <p className="truncate text-xs text-zinc-500 sm:whitespace-normal sm:break-words sm:text-sm">{description}</p>}
      </div>
      {actions && <div className="flex flex-wrap items-center gap-2">{actions}</div>}
    </div>
  )
}

/** Small emerald "View all" link used across section headers. */
export function ViewAllLink({ onClick, children }: { onClick: () => void; children?: React.ReactNode }) {
  return (
    <button
      onClick={onClick}
      className="inline-flex items-center gap-1 text-xs font-medium text-emerald-400 transition-colors hover:text-emerald-300"
    >
      {children ?? 'View all'} <ArrowUpRight className="size-3" />
    </button>
  )
}
