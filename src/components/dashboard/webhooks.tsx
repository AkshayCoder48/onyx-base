'use client'

import { useState } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import {
  Webhook as WebhookIcon,
  Plus,
  Loader2,
  Trash2,
  Zap,
  Power,
  Activity,
} from 'lucide-react'
import { useApi } from '@/lib/api'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Checkbox } from '@/components/ui/checkbox'
import { Badge } from '@/components/ui/badge'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import { EmptyState, PanelHeader, timeAgo } from './shared'
import { toast } from 'sonner'
import { cn } from '@/lib/utils'

/* ═══════════════════════════════════════════════════════════════════════════
   WEBHOOKS — event-driven HTTP callbacks with HMAC-SHA256 signatures.

   Register URLs, pick events, test-fire them, and watch the capped delivery
   log (each attempt recorded with status/latency/error). Triggers for solo
   devs: react to record.set / record.delete / file.upload / token.use /
   backup.create — no server needed beyond the webhook target itself.
   ═══════════════════════════════════════════════════════════════════════════ */

interface WebhookRow {
  id: string
  url: string
  secret: string
  events: string[]
  active: boolean
  createdAt: string
  lastFiredAt?: string | null
  lastStatus?: number | null
  lastError?: string | null
}

interface DeliveryRow {
  hookId: string
  event: string
  url: string
  status: number | null
  error: string | null
  ms: number | null
  ok: boolean
  at: string
}

const EVENTS = [
  'record.set',
  'record.delete',
  'file.upload',
  'token.use',
  'token.revoke',
  'backup.create',
  'backup.restore',
  'webhook.test',
]

export function WebhooksView() {
  const api = useApi()
  const qc = useQueryClient()
  const [createOpen, setCreateOpen] = useState(false)
  const [busy, setBusy] = useState(false)

  const { data, isLoading } = useQuery({
    queryKey: ['webhooks'],
    queryFn: () =>
      api<{ webhooks: WebhookRow[]; deliveries?: DeliveryRow[] }>(
        '/api/v1/webhooks?deliveries=1',
      ),
  })
  const hooks = data?.webhooks ?? []
  const deliveries = data?.deliveries ?? []

  async function toggle(hook: WebhookRow) {
    setBusy(true)
    try {
      await api(`/api/v1/webhooks/${hook.id}`, {
        method: 'PATCH',
        body: JSON.stringify({ active: !hook.active }),
      })
      toast.success(hook.active ? 'Webhook paused' : 'Webhook activated')
      qc.invalidateQueries({ queryKey: ['webhooks'] })
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Update failed')
    } finally {
      setBusy(false)
    }
  }

  async function remove(hook: WebhookRow) {
    setBusy(true)
    try {
      await api(`/api/v1/webhooks/${hook.id}`, { method: 'DELETE' })
      toast.success('Webhook deleted')
      qc.invalidateQueries({ queryKey: ['webhooks'] })
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Delete failed')
    } finally {
      setBusy(false)
    }
  }

  async function test(hook: WebhookRow) {
    try {
      await api(`/api/v1/webhooks/${hook.id}`, { method: 'POST' })
      toast.success('Test event fired — delivery runs in the background')
      setTimeout(() => qc.invalidateQueries({ queryKey: ['webhooks'] }), 2500)
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Test failed')
    }
  }

  return (
    <div className="space-y-4">
      <div className="panel">
        <PanelHeader
          title="Webhooks"
          meta={<span className="font-mono">{hooks.length} registered</span>}
          actions={
            <Button
              size="sm"
              onClick={() => setCreateOpen(true)}
              className="h-7 bg-emerald-500 text-[12px] text-emerald-950 hover:bg-emerald-400"
            >
              <Plus className="size-3.5" /> New webhook
            </Button>
          }
        />
        {isLoading ? (
          <div className="grid place-items-center py-12">
            <Loader2 className="size-5 animate-spin text-zinc-500" />
          </div>
        ) : hooks.length === 0 ? (
          <EmptyState
            icon={<WebhookIcon className="size-5" />}
            title="No webhooks yet"
            hint="Get notified over HTTP when records change, files upload, tokens are used, backups run — signed with HMAC-SHA256."
          />
        ) : (
          <div className="divide-y divide-zinc-800/70">
            {hooks.map((h) => (
              <div key={h.id} className="p-3">
                <div className="flex flex-wrap items-center gap-2">
                  <WebhookIcon className={cn('size-3.5', h.active ? 'text-emerald-400' : 'text-zinc-500')} />
                  <span className="max-w-[380px] truncate font-mono text-[12px] text-zinc-200">{h.url}</span>
                  <Badge variant="outline" className={cn('h-5 px-1.5 text-[10px]', h.active ? 'border-emerald-400/25 bg-emerald-400/10 text-emerald-400' : 'border-zinc-600/40 bg-zinc-800/40 text-zinc-500')}>
                    {h.active ? 'active' : 'paused'}
                  </Badge>
                  {h.lastStatus !== null && h.lastStatus !== undefined && (
                    <Badge variant="outline" className={cn('h-5 px-1.5 text-[10px]', h.lastStatus >= 200 && h.lastStatus < 400 ? 'border-emerald-400/25 bg-emerald-400/10 text-emerald-400' : 'border-red-400/25 bg-red-400/10 text-red-400')}>
                      last {h.lastStatus}
                    </Badge>
                  )}
                  <span className="ml-auto text-[10px] text-zinc-500">
                    {h.lastFiredAt ? `fired ${timeAgo(h.lastFiredAt)}` : 'never fired'} · secret {h.secret.slice(0, 6)}…
                  </span>
                </div>
                <div className="mt-1.5 flex flex-wrap gap-1">
                  {h.events.map((e) => (
                    <Badge key={e} variant="outline" className="h-4 px-1 text-[9px] text-zinc-400">
                      {e}
                    </Badge>
                  ))}
                </div>
                {h.lastError && (
                  <p className="mt-1 truncate text-[10px] text-red-400/80">{h.lastError}</p>
                )}
                <div className="mt-2 flex flex-wrap gap-1.5">
                  <Button variant="outline" size="sm" className="h-6 px-2 text-[11px]" onClick={() => void test(h)}>
                    <Zap className="size-3" /> Test
                  </Button>
                  <Button variant="outline" size="sm" className="h-6 px-2 text-[11px]" disabled={busy} onClick={() => void toggle(h)}>
                    <Power className="size-3" /> {h.active ? 'Pause' : 'Activate'}
                  </Button>
                  <Button variant="outline" size="sm" className="h-6 px-2 text-[11px] text-red-400 hover:bg-red-500/10" disabled={busy} onClick={() => void remove(h)}>
                    <Trash2 className="size-3" /> Delete
                  </Button>
                </div>
              </div>
            ))}
          </div>
        )}
      </div>

      {/* Delivery log */}
      <div className="panel">
        <PanelHeader
          title="Recent deliveries"
          meta={<span className="font-mono">{deliveries.length} attempts</span>}
        />
        {deliveries.length === 0 ? (
          <p className="p-4 text-center text-[11px] text-zinc-500">
            No deliveries yet — fire a Test event above.
          </p>
        ) : (
          <div className="divide-y divide-zinc-800/70 font-mono text-[11px]">
            {deliveries.slice(0, 25).map((d, i) => (
              <div key={i} className="flex flex-wrap items-center gap-x-3 gap-y-1 px-3 py-2">
                <span className={cn('size-1.5 rounded-full', d.ok ? 'bg-emerald-400' : 'bg-red-400')} />
                <span className="text-zinc-300">{d.event}</span>
                <span className={cn(d.ok ? 'text-emerald-400' : 'text-red-400')}>{d.status ?? 'ERR'}</span>
                <span className="text-zinc-500">{d.ms}ms</span>
                <span className="max-w-[280px] truncate text-zinc-500">{d.url}</span>
                <span className="ml-auto text-zinc-600">{timeAgo(d.at)}</span>
              </div>
            ))}
          </div>
        )}
      </div>

      <p className="text-[10px] leading-relaxed text-zinc-600">
        Every delivery is signed: <span className="font-mono">x-onyx-signature: sha256=HMAC(body, secret)</span>.
        Verify it in your handler before trusting the payload. Retries: 2× with backoff while the
        instance is warm; every attempt lands in the delivery log.
      </p>

      <CreateWebhookDialog
        open={createOpen}
        onOpenChange={setCreateOpen}
        onCreated={() => {
          setCreateOpen(false)
          qc.invalidateQueries({ queryKey: ['webhooks'] })
        }}
      />
    </div>
  )
}

function CreateWebhookDialog({
  open,
  onOpenChange,
  onCreated,
}: {
  open: boolean
  onOpenChange: (v: boolean) => void
  onCreated: () => void
}) {
  const api = useApi()
  const [busy, setBusy] = useState(false)
  const [fUrl, setFUrl] = useState('')
  const [events, setEvents] = useState<Record<string, boolean>>({ 'record.set': true, 'record.delete': true, 'file.upload': true, 'webhook.test': true })
  const [created, setCreated] = useState<WebhookRow | null>(null)

  async function create() {
    if (!/^https?:\/\//i.test(fUrl.trim())) {
      toast.error('Enter an http(s) URL')
      return
    }
    setBusy(true)
    try {
      const res = await api<{ webhook: WebhookRow }>('/api/v1/webhooks', {
        method: 'POST',
        body: JSON.stringify({
          url: fUrl.trim(),
          events: Object.entries(events)
            .filter(([, v]) => v === true)
            .map(([k]) => k),
        }),
      })
      setCreated(res.webhook)
      onCreated()
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Create failed')
    } finally {
      setBusy(false)
    }
  }

  function reset() {
    setFUrl('')
    setCreated(null)
    setEvents({ 'record.set': true, 'record.delete': true, 'file.upload': true, 'webhook.test': true })
  }

  return (
    <Dialog open={open} onOpenChange={(v) => { if (!v) reset(); onOpenChange(v) }}>
      <DialogContent className="max-w-lg border-zinc-800 bg-zinc-950">
        <DialogHeader>
          <DialogTitle className="font-display text-[14px] text-zinc-100">New webhook</DialogTitle>
          <DialogDescription className="text-[11px] text-zinc-500">
            Events are POSTed as JSON with an HMAC-SHA256 signature header.
          </DialogDescription>
        </DialogHeader>
        {created ? (
          <div className="space-y-2">
            <p className="text-[11px] text-zinc-400">Copy your webhook secret now — shown once:</p>
            <div className="flex items-center gap-2 rounded-md border border-zinc-800 bg-zinc-900/60 px-2.5 py-2">
              <code className="flex-1 truncate font-mono text-[11px] text-emerald-400">{created.secret}</code>
              <Button
                variant="ghost"
                size="sm"
                className="h-6 px-2 text-[11px]"
                onClick={() => {
                  void navigator.clipboard.writeText(created.secret)
                  toast.success('Secret copied')
                }}
              >
                Copy
              </Button>
            </div>
            <DialogFooter>
              <Button size="sm" className="h-7 bg-emerald-500 text-[12px] text-emerald-950 hover:bg-emerald-400" onClick={() => { reset(); onOpenChange(false) }}>
                Done
              </Button>
            </DialogFooter>
          </div>
        ) : (
          <>
            <div className="space-y-3">
              <div className="space-y-1">
                <Label className="text-[10px] uppercase tracking-wider text-zinc-500">Target URL</Label>
                <Input
                  value={fUrl}
                  onChange={(e) => setFUrl(e.target.value)}
                  placeholder="https://example.com/hooks/onyxbase"
                  className="h-8 border-zinc-800 bg-zinc-900/60 text-[12px]"
                />
              </div>
              <div>
                <Label className="mb-1.5 text-[10px] uppercase tracking-wider text-zinc-500">Events</Label>
                <div className="grid grid-cols-2 gap-1.5 sm:grid-cols-3">
                  {EVENTS.map((e) => (
                    <label key={e} className="flex cursor-pointer items-center gap-1.5 rounded-md border border-zinc-800 bg-zinc-900/60 px-2 py-1.5">
                      <Checkbox checked={!!events[e]} onCheckedChange={(v) => setEvents((cur) => ({ ...cur, [e]: v === true }))} />
                      <span className="text-[11px] text-zinc-300">{e}</span>
                    </label>
                  ))}
                </div>
              </div>
            </div>
            <DialogFooter>
              <Button variant="outline" size="sm" className="h-7 text-[12px]" onClick={() => { reset(); onOpenChange(false) }}>
                Cancel
              </Button>
              <Button size="sm" className="h-7 bg-emerald-500 text-[12px] text-emerald-950 hover:bg-emerald-400" disabled={busy} onClick={() => void create()}>
                {busy && <Loader2 className="mr-1 size-3 animate-spin" />} Create
              </Button>
            </DialogFooter>
          </>
        )}
      </DialogContent>
    </Dialog>
  )
}
