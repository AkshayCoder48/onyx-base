'use client'

import { useEffect } from 'react'
import {
  LayoutDashboard,
  Table2,
  KeyRound,
  HardDrive,
  Gauge,
  KeySquare,
  Share2,
  Webhook,
  BookOpen,
  TerminalSquare,
  BarChart3,
  ScrollText,
  Settings,
  ShieldCheck,
  Blocks,
  Activity,
  Wrench,
  Brain,
  Sparkles,
} from 'lucide-react'
import { useOnyxBase, type ViewKey, type SettingsTab } from '@/lib/store'
import { cn } from '@/lib/utils'
import { Sheet, SheetContent } from '@/components/ui/sheet'

/* ═══════════════════════════════════════════════════════════════════════════
   Navigation model — the user's mandated structure.

   Sidebar (desktop ≥lg: fixed 240px rail; mobile: Sheet drawer).
   Nav groups carry tiny uppercase zinc-500 labels. Items are compact
   h-8 rows with size-4 icons. Active = emerald-400 2px left border +
   bg-zinc-800/60 + text-zinc-50; inactive = zinc-400 hover:zinc-200.
   The four Settings sub-items all route to the `settings` view and switch
   its internal tab via the store's `settingsTab`.
   ═══════════════════════════════════════════════════════════════════════════ */

export interface NavItem {
  key: ViewKey
  label: string
  icon: React.ComponentType<{ className?: string }>
  /** For Settings sub-items — the tab to select inside the settings view. */
  settingsTab?: SettingsTab
}

export interface NavGroup {
  group: string | null
  items: NavItem[]
}

export const NAV_GROUPS: NavGroup[] = [
  {
    group: null,
    items: [{ key: 'overview', label: 'Overview', icon: LayoutDashboard }],
  },
  {
    group: 'Database',
    items: [
      { key: 'database', label: 'Data Explorer', icon: Table2 },
      { key: 'collections', label: 'Tables', icon: Table2 },
      { key: 'keys', label: 'Keys', icon: KeyRound },
    ],
  },
  {
    group: 'Storage',
    items: [
      { key: 'storage', label: 'Files', icon: HardDrive },
      { key: 'storage-usage', label: 'Usage', icon: Gauge },
    ],
  },
  {
    group: 'Tools',
    items: [{ key: 'tools', label: 'Fusion Tools', icon: Wrench }],
  },
  {
    group: 'Knowledge',
    items: [{ key: 'knowledge', label: 'Recall', icon: Brain }],
  },
  {
    group: 'AI',
    items: [{ key: 'ai', label: 'AI & Intelligence', icon: Sparkles }],
  },
  {
    group: 'Developer',
    items: [
      { key: 'api-keys', label: 'API Keys', icon: KeySquare },
      { key: 'share-tokens', label: 'Share Tokens', icon: Share2 },
      { key: 'webhooks', label: 'Webhooks', icon: Webhook },
      { key: 'docs', label: 'API Docs', icon: BookOpen },
      { key: 'playground', label: 'API Explorer', icon: TerminalSquare },
    ],
  },
  {
    group: 'Activity',
    items: [
      { key: 'analytics', label: 'Operations', icon: BarChart3 },
      { key: 'logs', label: 'Logs', icon: ScrollText },
    ],
  },
  {
    group: 'Settings',
    items: [
      { key: 'settings', label: 'General', icon: Settings, settingsTab: 'general' },
      { key: 'settings', label: 'Access', icon: ShieldCheck, settingsTab: 'access' },
      { key: 'settings', label: 'Integrations', icon: Blocks, settingsTab: 'integrations' },
      { key: 'settings', label: 'Diagnostics', icon: Activity, settingsTab: 'diagnostics' },
    ],
  },
]

/** Find the nav entry for a view (+ settings tab context). */
export function findNavItem(view: ViewKey, settingsTab: SettingsTab): { group: string | null; item: NavItem } | null {
  for (const g of NAV_GROUPS) {
    for (const item of g.items) {
      if (item.key === view) {
        if (view === 'settings') {
          if (item.settingsTab === settingsTab) return { group: g.group, item }
        } else {
          return { group: g.group, item }
        }
      }
    }
  }
  // settings fallback: any settings item
  for (const g of NAV_GROUPS) {
    for (const item of g.items) {
      if (item.key === view) return { group: g.group, item }
    }
  }
  return null
}

/** Wordmark: ONYXBASE in Space Grotesk 600 + emerald status dot
    (pulsing only while the realtime socket is connected). */
function Wordmark({ className }: { className?: string }) {
  const connected = useOnyxBase((s) => s.realtimeConnected)
  return (
    <div className={cn('flex items-center gap-2', className)}>
      <span className="font-display text-[15px] font-semibold tracking-[0.08em] text-zinc-100">
        ONYXBASE
      </span>
      <span
        className={cn(
          'ml-auto size-1.5 shrink-0 rounded-full',
          connected ? 'bg-emerald-500 pulse-dot' : 'bg-zinc-600',
        )}
        title={connected ? 'Realtime connected' : 'Realtime offline'}
        aria-label={connected ? 'Realtime connected' : 'Realtime offline'}
      />
    </div>
  )
}

/** A single compact nav row (h-8, px-2, rounded-md). */
function NavRow({
  item,
  active,
  onSelect,
}: {
  item: NavItem
  active: boolean
  onSelect: () => void
}) {
  const Icon = item.icon
  return (
    <button
      onClick={onSelect}
      aria-current={active ? 'page' : undefined}
      className={cn(
        'relative flex h-8 w-full items-center gap-2 rounded-md px-2 text-[13px] transition-colors',
        active
          ? 'bg-zinc-800/60 text-zinc-50'
          : 'text-zinc-400 hover:bg-zinc-800/40 hover:text-zinc-200',
      )}
    >
      {/* emerald-400 2px left border indicator (active only) */}
      {active && (
        <span className="absolute inset-y-[3px] left-0 w-0.5 rounded-full bg-emerald-400" aria-hidden="true" />
      )}
      <Icon className="size-4 shrink-0" />
      <span className="truncate text-left">{item.label}</span>
    </button>
  )
}

/** Shared nav body — rendered inside the desktop rail and the mobile sheet. */
function NavBody({ onNavigate }: { onNavigate?: () => void }) {
  const activeView = useOnyxBase((s) => s.activeView)
  const settingsTab = useOnyxBase((s) => s.settingsTab)
  const setView = useOnyxBase((s) => s.setView)
  const setSettingsTab = useOnyxBase((s) => s.setSettingsTab)

  function select(item: NavItem) {
    if (item.settingsTab) setSettingsTab(item.settingsTab)
    setView(item.key)
    onNavigate?.()
  }

  return (
    <nav className="flex-1 overflow-y-auto scroll-slim px-2 py-3" aria-label="Main navigation">
      {NAV_GROUPS.map((section, i) => (
        <div key={section.group ?? 'overview'} className={cn(i > 0 && 'mt-4')}>
          {section.group && (
            <div className="mb-1 px-2 text-[10px] font-medium uppercase tracking-wider text-zinc-500">
              {section.group}
            </div>
          )}
          <div className="space-y-0.5">
            {section.items.map((item, j) => {
              const active =
                item.key === activeView &&
                (item.key !== 'settings' || item.settingsTab === settingsTab)
              return <NavRow key={`${item.key}-${item.settingsTab ?? j}`} item={item} active={active} onSelect={() => select(item)} />
            })}
          </div>
        </div>
      ))}
    </nav>
  )
}

/** Desktop sidebar — fixed-width (240px) rail. */
export function Sidebar() {
  return (
    <aside className="hidden lg:flex w-60 shrink-0 flex-col border-r border-zinc-800 bg-[#0b0b0e]">
      <div className="flex h-12 shrink-0 items-center border-b border-zinc-800 px-4">
        <Wordmark />
      </div>
      <NavBody />
      <div className="shrink-0 border-t border-zinc-800 px-4 py-2">
        <span className="font-mono text-[10px] uppercase tracking-wider text-zinc-600">
          v8 · fusion engine
        </span>
      </div>
    </aside>
  )
}

/** Mobile navigation — left Sheet drawer controlled by the shell. */
export function NavSheet({ open, onOpenChange }: { open: boolean; onOpenChange: (v: boolean) => void }) {
  // Lock body scroll while the drawer is open.
  useEffect(() => {
    if (!open) return
    const prev = document.body.style.overflow
    document.body.style.overflow = 'hidden'
    return () => {
      document.body.style.overflow = prev
    }
  }, [open])

  return (
    <Sheet open={open} onOpenChange={onOpenChange}>
      <SheetContent
        side="left"
        className="w-72 gap-0 border-zinc-800 bg-[#0b0b0e] p-0 [&>button:last-child]:top-3"
      >
        <div className="flex h-12 shrink-0 items-center border-b border-zinc-800 pr-10">
          <Wordmark className="w-full px-4" />
        </div>
        <NavBody onNavigate={() => onOpenChange(false)} />
        <div className="shrink-0 border-t border-zinc-800 px-4 py-2">
          <span className="font-mono text-[10px] uppercase tracking-wider text-zinc-600">
            v8 · fusion engine
          </span>
        </div>
      </SheetContent>
    </Sheet>
  )
}
