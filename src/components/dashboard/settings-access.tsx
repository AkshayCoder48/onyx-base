'use client'

import { useQuery } from '@tanstack/react-query'
import { ShieldCheck, Share2, Webhook } from 'lucide-react'
import { useApi, type ShareTokenView } from '@/lib/api'
import { useOnyxBase } from '@/lib/store'
import { Button } from '@/components/ui/button'

export function AccessTab() {
  const setView = useOnyxBase((s) => s.setView)
  const api = useApi()

  // V3: share tokens moved to their dedicated view (full management:
  // scopes, granular permissions, usage, regenerate, one-time secrets).
  // The query stays live so the badge count below is always fresh.
  const { data } = useQuery({
    queryKey: ['share-tokens'],
    queryFn: () => api<{ shareTokens: ShareTokenView[] }>('/api/dashboard/share-tokens'),
  })
  const tokens = data?.shareTokens ?? []
  const active = tokens.filter((t) => !t.revoked && (!t.expiresAt || new Date(t.expiresAt).getTime() > Date.now())).length

  return (
    <div className="space-y-3">
      <div className="panel-sub flex items-start gap-2.5 p-3">
        <ShieldCheck className="mt-0.5 size-3.5 shrink-0 text-emerald-400" />
        <p className="text-[11px] leading-relaxed text-zinc-400">
          <strong className="text-zinc-200">Never paste your master API key into public HTML.</strong> A share token is
          scoped (one key, a whole table, or the account), permission-checked per operation, rate-limited per IP,
          optionally expiring and IP-allowlisted — and can be revoked instantly.
        </p>
      </div>

      <div className="panel p-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <div className="font-display text-[14px] font-semibold text-zinc-100">Share tokens</div>
            <p className="mt-0.5 text-[11px] text-zinc-500">
              {active} active · {tokens.length} total — now managed in their own section with full
              permissions editing, usage stats, rotation and one-time secrets.
            </p>
          </div>
          <Button size="sm" className="h-7 bg-emerald-500 text-[12px] text-emerald-950 hover:bg-emerald-400" onClick={() => setView('share-tokens')}>
            <Share2 className="size-3.5" /> Manage share tokens
          </Button>
        </div>
      </div>

      <div className="panel p-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <div className="font-display text-[14px] font-semibold text-zinc-100">Webhooks</div>
            <p className="mt-0.5 text-[11px] text-zinc-500">
              HMAC-signed HTTP callbacks on record/file/token/backup events — triggers without a server.
            </p>
          </div>
          <Button size="sm" variant="outline" className="h-7 text-[12px]" onClick={() => setView('webhooks')}>
            <Webhook className="size-3.5" /> Manage webhooks
          </Button>
        </div>
      </div>
    </div>
  )
}
