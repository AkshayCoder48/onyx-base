'use client'

/** Telegram account: live self-test, active sessions, full sign-out. */
import { useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { Button } from '@/components/ui/button'
import { api } from '@/lib/api'
import { useOnyxBase } from '@/lib/store'

interface Session { id: string; current: boolean; device: string; app: string; country: string; lastActive: string }
interface Step { step: string; ms: number; ok: boolean; detail?: string }

export function TelegramAccountPanel() {
  const clearSession = useOnyxBase((s) => s.clearSession)
  const apiKey = useOnyxBase((s) => s.apiKey)
  const [steps, setSteps] = useState<Step[]>([])
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const sessions = useQuery({ queryKey: ['tg-sessions'], queryFn: () => api<{ sessions: Session[] }>('/api/v10/sessions') })

  const run = async (fn: () => Promise<void>) => {
    setBusy(true)
    setError('')
    try {
      await fn()
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Request failed')
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="space-y-4 rounded-lg border border-zinc-800 bg-[#101013] p-4">
      <div>
        <h3 className="text-sm font-semibold text-zinc-100">Telegram account (MTProto)</h3>
        <p className="text-xs text-zinc-500">Your database is the Saved Messages chat of this account. Do not delete messages tagged #onyxkv, #onyxidx or #onyxfile.</p>
      </div>

      <div className="space-y-2">
        <Button size="sm" disabled={busy} onClick={() => run(async () => setSteps((await api<{ steps: Step[] }>('/api/v10/selftest', { method: 'POST' })).steps))}>
          {busy ? 'Working…' : 'Run live storage self-test'}
        </Button>
        {steps.length > 0 && (
          <table className="w-full text-xs">
            <tbody>
              {steps.map((s) => (
                <tr key={s.step} className="border-t border-zinc-800">
                  <td className="py-1 text-zinc-300">{s.step}</td>
                  <td className={s.ok ? 'text-emerald-400' : 'text-red-400'}>{s.ok ? 'pass' : s.detail || 'fail'}</td>
                  <td className="text-right font-mono text-zinc-500">{s.ms} ms</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>

      <div className="space-y-1">
        <h4 className="text-xs font-semibold text-zinc-400">Active Telegram sessions</h4>
        {sessions.data?.sessions.map((s) => (
          <div key={s.id} className="flex items-center justify-between gap-2 border-t border-zinc-800 py-1.5 text-xs">
            <span className="text-zinc-300">
              {s.device} · {s.app} · {s.country} {s.current && <b className="text-emerald-400">(this server)</b>}
            </span>
            {!s.current && (
              <Button
                size="sm"
                variant="outline"
                disabled={busy}
                onClick={() => window.confirm('Revoke this Telegram session?') && run(async () => {
                  await api(`/api/v10/sessions?id=${s.id}`, { method: 'DELETE' })
                  await sessions.refetch()
                })}
              >
                Revoke
              </Button>
            )}
          </div>
        ))}
        {sessions.isError && <p className="text-xs text-red-400">Could not load sessions.</p>}
      </div>

      <Button
        size="sm"
        variant="destructive"
        disabled={busy}
        onClick={() => window.confirm('Sign out of Telegram on this server? Every API key and shared link of this login stops working.') && run(async () => {
          await api('/api/auth/logout', { method: 'POST', body: JSON.stringify({ revokeTelegram: true }), apiKey: apiKey ?? undefined })
          clearSession()
        })}
      >
        Revoke Telegram authorization
      </Button>
      {error && <p className="text-xs text-red-400">{error}</p>}
    </div>
  )
}
