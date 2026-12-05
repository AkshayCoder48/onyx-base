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
  | 'api-keys'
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
  plan: string
  apiKeyName: string
  createdAt: string
  counts: { records: number; collections: number; apiKeys: number; logs: number }
  /** True when authenticated via an `onyxbase_*` admin key. */
  isAdmin?: boolean
}

interface OnyxBaseState {
  apiKey: string | null
  user: SessionUser | null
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
}

export const useOnyxBase = create<OnyxBaseState>()(
  persist(
    (set) => ({
      apiKey: null,
      user: null,
      activeView: 'overview',
      activeCollection: 'default',
      realtimeConnected: false,
      useAdminMode: true,
      settingsTab: 'general',
      setSession: (apiKey, user) => set({ apiKey, user, useAdminMode: user.isAdmin ? true : false }),
      clearSession: () =>
        set({
          apiKey: null,
          user: null,
          activeView: 'overview',
          activeCollection: 'default',
          realtimeConnected: false,
          useAdminMode: true,
          settingsTab: 'general',
        }),
      setUser: (user) => set({ user }),
      setView: (view) => set({ activeView: view }),
      setCollection: (name) => set({ activeCollection: name }),
      setRealtimeConnected: (v) => set({ realtimeConnected: v }),
      setAdminMode: (v) => set({ useAdminMode: v }),
      setSettingsTab: (tab) => set({ settingsTab: tab }),
    }),
    {
      name: 'cloudkv-session',
      version: 5,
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
      migrate: (persisted, version) => {
        const state = (persisted ?? {}) as Record<string, unknown>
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
        if (state.activeView !== undefined && ![
          'overview', 'database', 'collections', 'keys', 'storage', 'storage-usage',
          'api-keys', 'docs', 'playground', 'analytics', 'logs', 'settings',
        ].includes(state.activeView as string)) {
          state.activeView = 'overview'
        }
        if (typeof state.settingsTab !== 'string' || !['general', 'access', 'integrations', 'diagnostics'].includes(state.settingsTab)) {
          state.settingsTab = 'general'
        }
        return state as unknown as OnyxBaseState
      },
      partialize: (s) => ({
        apiKey: s.apiKey,
        user: s.user,
        activeView: s.activeView,
        activeCollection: s.activeCollection,
        useAdminMode: s.useAdminMode,
        settingsTab: s.settingsTab,
      }),
    },
  ),
)
