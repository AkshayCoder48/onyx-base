'use client'

import { create } from 'zustand'
import { persist } from 'zustand/middleware'

/**
 * Navigation model (part 1 rebuild — dark database platform shell):
 *   overview            → Overview
 *   database            → Data Explorer
 *   collections         → Collections
 *   keys                → Keys (flat table across all collections)
 *   storage             → Files
 *   storage-usage       → Usage
 *   api-keys / docs / playground → Developer group
 *   analytics / logs    → Activity group (analytics = "Operations")
 *   settings           → Settings; the Settings sub-items
 *                        (General/Access/Integrations/Diagnostics) all route
 *                        here and select the internal tab via `settingsTab`.
 */
export type ViewKey =
  | 'overview'
  | 'database'
  | 'collections'
  | 'keys'
  | 'storage'
  | 'storage-usage'
  | 'tools'
  | 'knowledge'
  | 'ai'
  | 'api-keys'
  | 'share-tokens'
  | 'webhooks'
  | 'docs'
  | 'playground'
  | 'analytics'
  | 'logs'
  | 'settings'

/** Internal tab inside the Settings view (subagent 2 builds the tabs). */
export type SettingsTab = 'general' | 'access' | 'integrations' | 'diagnostics'

export interface SessionUser {
  userId: string
  name: string | null
  email?: string | null
  plan: string
  apiKeyName: string
  createdAt: string
  counts: { records: number; collections: number; apiKeys: number; logs: number }
  /** True when authenticated via an `onyxbase_*` admin key. */
  isAdmin?: boolean
}

/** One saved account in the multi-account session ring (instant switching). */
export interface SavedAccount {
  userId: string
  apiKey: string
  user: SessionUser
  savedAt: string
}

interface OnyxBaseState {
  apiKey: string | null
  user: SessionUser | null
  /** All signed-in accounts — multiple simultaneous sessions. */
  accounts: SavedAccount[]
  activeView: ViewKey
  activeCollection: string
  realtimeConnected: boolean
  /** When true AND user.isAdmin, the admin dashboard is shown instead of the regular dashboard. */
  useAdminMode: boolean
  /** Selected tab inside the Settings view. */
  settingsTab: SettingsTab
  setSession: (apiKey: string, user: SessionUser) => void
  clearSession: () => void
  setUser: (user: SessionUser) => void
  setView: (view: ViewKey) => void
  setCollection: (name: string) => void
  setRealtimeConnected: (v: boolean) => void
  setAdminMode: (v: boolean) => void
  setSettingsTab: (tab: SettingsTab) => void
  /** Instantly switch the active account (no network — the key is local). */
  switchAccount: (userId: string) => void
  /** Remove a saved account from the ring (signs it out). */
  removeAccount: (userId: string) => void
}

export const useOnyxBase = create<OnyxBaseState>()(
  persist(
    (set, get) => ({
      apiKey: null,
      user: null,
      accounts: [],
      activeView: 'overview',
      activeCollection: 'default',
      realtimeConnected: false,
      useAdminMode: true,
      settingsTab: 'general',
      setSession: (apiKey, user) =>
        set((s) => {
          // Multi-account ring: keep every previously signed-in account and
          // make this one active — switching later is instant (local swap).
          const accounts = [
            ...s.accounts.filter((a) => a.userId !== user.userId),
            { userId: user.userId, apiKey, user, savedAt: new Date().toISOString() },
          ].slice(-8)
          return { apiKey, user, accounts, useAdminMode: user.isAdmin ? true : false, activeView: 'overview' as ViewKey }
        }),
      clearSession: () =>
        set((s) => {
          // revoke this dashboard session server-side (best effort)
          if (s.apiKey) void fetch('/api/auth/logout', { method: 'POST', headers: { Authorization: `Bearer ${s.apiKey}` } }).catch(() => {})
          // Sign out ONLY the active account; other saved accounts remain.
          const accounts = s.accounts.filter((a) => a.userId !== s.user?.userId)
          const next = accounts[accounts.length - 1] ?? null
          return {
            apiKey: next ? next.apiKey : null,
            user: next ? next.user : null,
            accounts,
            activeView: 'overview' as ViewKey,
            activeCollection: 'default',
            realtimeConnected: false,
            useAdminMode: next ? (next.user.isAdmin ? true : false) : true,
            settingsTab: 'general' as SettingsTab,
          }
        }),
      setUser: (user) =>
        set((s) => ({
          user,
          accounts: s.accounts.map((a) => (a.userId === user.userId ? { ...a, user } : a)),
        })),
      setView: (view) => set({ activeView: view }),
      setCollection: (name) => set({ activeCollection: name }),
      setRealtimeConnected: (v) => set({ realtimeConnected: v }),
      setAdminMode: (v) => set({ useAdminMode: v }),
      setSettingsTab: (tab) => set({ settingsTab: tab }),
      switchAccount: (userId) => {
        const found = get().accounts.find((a) => a.userId === userId)
        if (!found) return
        set({
          apiKey: found.apiKey,
          user: found.user,
          useAdminMode: found.user.isAdmin ? true : false,
          activeView: 'overview',
          settingsTab: 'general',
        })
      },
      removeAccount: (userId) =>
        set((s) => {
          const accounts = s.accounts.filter((a) => a.userId !== userId)
          if (s.user?.userId !== userId) return { accounts }
          const next = accounts[accounts.length - 1] ?? null
          return {
            accounts,
            apiKey: next ? next.apiKey : null,
            user: next ? next.user : null,
            activeView: 'overview' as ViewKey,
            useAdminMode: next ? (next.user.isAdmin ? true : false) : true,
          }
        }),
    }),
    {
      name: 'cloudkv-session',
      version: 7,
      // Migrations:
      //   v1 → v2: the retired 'email-otp' view moves to Email Automation.
      //   v2 → v3: the SQLite SQL workspace (SQL Editor + Tables tabs) was
      //            removed — those tabs land on the KV Database tab so a
      //            stale persisted tab can never blank the dashboard.
      //   v3 → v4: the AI Assistant was removed from the product entirely —
      //            its persisted view lands on Overview.
      //   v4 → v5: dark platform navigation rebuild — 'email-automation',
      //            'share' and 'diagnostics' were folded into Settings
      //            (tabs), and 'keys' / 'storage-usage' were added.
      //   v5 → v6: multi-account support — the current session folds into the
      //            new accounts ring (apiKey + user become ring entries).
      migrate: (persisted, version) => {
        const state = (persisted ?? {}) as Record<string, unknown>
        if (version < 7) {
          // V10: password / Bot-era API keys are gone — sign in with Telegram
          return { ...state, apiKey: null, user: null, accounts: [], activeView: 'overview' } as never
        }
        if (version < 2 && state.activeView === 'email-otp') {
          state.activeView = 'email-automation'
        }
        if (version < 3 && (state.activeView === 'sql' || state.activeView === 'tables')) {
          state.activeView = 'database'
        }
        if (version < 4 && state.activeView === 'assistant') {
          state.activeView = 'overview'
        }
        if (version < 5 && ['email-automation', 'share', 'diagnostics'].includes(state.activeView as string)) {
          // keep a previous diagnostics destination as the settings tab
          if (state.activeView === 'diagnostics') state.settingsTab = 'diagnostics'
          state.activeView = 'settings'
        }
        if (version < 6) {
          // Fold the legacy single-session into the multi-account ring.
          const apiKey = typeof state.apiKey === 'string' ? state.apiKey : null
          const user = (state.user ?? null) as SessionUser | null
          state.accounts =
            apiKey && user && user.userId
              ? [{ userId: user.userId, apiKey, user, savedAt: new Date().toISOString() }]
              : []
        }
        if (state.activeView !== undefined && ![
          'overview', 'database', 'collections', 'keys', 'storage', 'storage-usage',
          'tools', 'knowledge', 'ai',
          'api-keys', 'docs', 'playground', 'analytics', 'logs', 'settings',
        ].includes(state.activeView as string)) {
          state.activeView = 'overview'
        }
        if (typeof state.settingsTab !== 'string' || !['general', 'access', 'integrations', 'diagnostics'].includes(state.settingsTab)) {
          state.settingsTab = 'general'
        }
        if (!Array.isArray(state.accounts)) state.accounts = []
        return state as unknown as OnyxBaseState
      },
      partialize: (s) => ({
        apiKey: s.apiKey,
        user: s.user,
        accounts: s.accounts,
        activeView: s.activeView,
        activeCollection: s.activeCollection,
        useAdminMode: s.useAdminMode,
        settingsTab: s.settingsTab,
      }),
    },
  ),
)
