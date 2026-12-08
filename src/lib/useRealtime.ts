'use client'

import { useEffect, useRef } from 'react'
import { useOnyxBase } from '@/lib/store'
import { useQueryClient } from '@tanstack/react-query'

/**
 * V8 Fusion realtime: the ETag change-feed.
 *
 * The dashboard polls GET /api/v8/poll every ~2.5s with If-None-Match. The
 * server answers 304 (empty body, near-zero cost) while the account's
 * durable rev is unchanged; ANY change — a write on this instance, a write
 * on another serverless instance, or an operation made through the Telegram
 * bot — bumps the pin and flips the poll to 200, at which point we
 * invalidate the dashboard queries and they refetch from the REST API.
 *
 * Mutations on THIS device still render instantly via the optimistic cache
 * updates in the record dialog / table (read-your-writes); the change-feed
 * is what keeps OTHER sessions and other devices converging without a
 * manual refresh — with no socket.io sidecar to fall over on serverless.
 */
export function useRealtime() {
  const apiKey = useOnyxBase((s) => s.apiKey)
  const userId = useOnyxBase((s) => s.user?.userId)
  const setRealtimeConnected = useOnyxBase((s) => s.setRealtimeConnected)
  const qc = useQueryClient()
  const etagRef = useRef<string | null>(null)

  useEffect(() => {
    if (!apiKey || !userId) return
    let stopped = false
    let consecutiveFailures = 0

    const invalidate = () => {
      qc.invalidateQueries({ queryKey: ['records'] })
      qc.invalidateQueries({ queryKey: ['stats'] })
      qc.invalidateQueries({ queryKey: ['logs'] })
      qc.invalidateQueries({ queryKey: ['analytics'] })
      qc.invalidateQueries({ queryKey: ['collections'] })
    }

    const tick = async () => {
      if (stopped) return
      // Skip ticks when the tab is hidden (browsers throttle timers anyway —
      // don't burn the serverless budget on a dashboard nobody is looking at).
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return
      try {
        const headers: Record<string, string> = { Authorization: `Bearer ${apiKey}` }
        if (etagRef.current) headers['If-None-Match'] = etagRef.current
        const res = await fetch('/api/v8/poll', { headers, cache: 'no-store' })
        if (stopped) return
        const etag = res.headers.get('ETag')
        if (res.status === 304) {
          setRealtimeConnected(true)
          consecutiveFailures = 0
          return // nothing changed — the cheapest possible round trip
        }
        if (etag) etagRef.current = etag
        if (res.ok) {
          setRealtimeConnected(true)
          consecutiveFailures = 0
          invalidate() // rev moved: refetch the dashboard data
        } else {
          consecutiveFailures++
          if (consecutiveFailures >= 3) setRealtimeConnected(false)
        }
      } catch {
        if (stopped) return
        consecutiveFailures++
        if (consecutiveFailures >= 3) setRealtimeConnected(false)
      }
    }

    // Kick one immediate tick on mount, then the steady change-feed cadence.
    void tick()
    const interval = setInterval(tick, 2500)
    const onVisible = () => {
      if (document.visibilityState === 'visible') void tick()
    }
    document.addEventListener('visibilitychange', onVisible)

    return () => {
      stopped = true
      clearInterval(interval)
      document.removeEventListener('visibilitychange', onVisible)
      setRealtimeConnected(false)
    }
  }, [apiKey, userId, qc, setRealtimeConnected])
}
