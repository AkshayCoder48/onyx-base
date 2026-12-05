'use client'

import { useState } from 'react'
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogFooter, DialogDescription } from '@/components/ui/dialog'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Textarea } from '@/components/ui/textarea'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { TypeBadge, durableRetryWaitMs } from './shared'
import { useApi, type RecordView, type CollectionView } from '@/lib/api'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { Loader2, Save, Braces, Copy } from 'lucide-react'
import { toast } from 'sonner'

interface Props {
  open: boolean
  onOpenChange: (v: boolean) => void
  /** existing record to edit, or null to create */
  record?: RecordView | null
}

const TYPES = ['string', 'number', 'boolean', 'object', 'array']

export function RecordDialog({ open, onOpenChange, record }: Props) {
  const api = useApi()

  const { data: collectionsData } = useQuery({
    queryKey: ['collections'],
    queryFn: () => api<{ collections: CollectionView[] }>('/api/dashboard/collections'),
    enabled: open,
  })
  const collections = collectionsData?.collections ?? []

  // The form remounts fresh on every open (keyed by record identity) and
  // seeds its fields through useState initializers — no effect-sync, no
  // cascading re-render.
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-lg border-zinc-800 bg-[#101013] sm:max-w-lg">
        {open && (
          <RecordForm
            key={record ? `edit:${record.collection}/${record.key}` : 'create'}
            record={record ?? null}
            collections={collections}
            onOpenChange={onOpenChange}
          />
        )}
      </DialogContent>
    </Dialog>
  )
}

function RecordForm({
  record,
  collections,
  onOpenChange,
}: {
  record: RecordView | null
  collections: CollectionView[]
  onOpenChange: (v: boolean) => void
}) {
  const api = useApi()
  const qc = useQueryClient()
  const [key, setKey] = useState(record?.key ?? '')
  const [rawValue, setRawValue] = useState(
    record ? formatForEditor(record.value, record.valueType) : '',
  )
  const [type, setType] = useState(record?.valueType ?? 'string')
  const [collection, setCollection] = useState(record?.collection ?? 'default')
  const [saving, setSaving] = useState(false)

  // Re-format the editor contents when the user switches type.
  function changeType(next: string) {
    setType(next)
    setRawValue((cur) => coerceToType(cur, next))
  }

  /** Light auto-detect: when the typed text unambiguously parses as a JSON
   *  object/array (starts with { or [ AND JSON.parse succeeds), switch the
   *  type selector automatically. Strings never auto-flip to number/boolean. */
  function onValueChange(next: string) {
    setRawValue(next)
    if (type === 'string') {
      const t = next.trim()
      if (t.startsWith('{') || t.startsWith('[')) {
        try {
          const parsed = JSON.parse(t)
          if (parsed && typeof parsed === 'object') {
            setType(Array.isArray(parsed) ? 'array' : 'object')
          }
        } catch {
          /* incomplete JSON while typing — leave as string */
        }
      }
    }
  }

  function buildValue(): unknown {
    return parseForStorage(rawValue, type)
  }

  /** Pretty-print the value when it parses as JSON. */
  function formatJson() {
    try {
      const parsed = JSON.parse(rawValue)
      setRawValue(JSON.stringify(parsed, null, 2))
      if (type === 'string') setType(Array.isArray(parsed) ? 'array' : 'object')
      toast.success('Formatted JSON')
    } catch {
      toast.error('Not valid JSON — nothing to format')
    }
  }

  async function copyValue() {
    try {
      await navigator.clipboard.writeText(rawValue)
      toast.success('Value copied')
    } catch {
      toast.error('Clipboard unavailable')
    }
  }

  async function save() {
    if (!key.trim()) {
      toast.error('Key is required')
      return
    }
    setSaving(true)
    // V6 optimistic echo — the record appears in the explorer instantly.
    const collection0 = collection
    const key0 = key.trim()
    const value0 = buildValue()
    const before = qc.getQueryData<{ records: import('@/lib/api').RecordView[] }>(['records'])
    if (before) {
      const next = [
        ...before.records.filter((r) => !(r.key === key0 && r.collection === collection0)),
        {
          key: key0,
          value: value0,
          valueType: type,
          collection: collection0,
          updatedAt: new Date().toISOString(),
          createdAt: record?.createdAt ?? new Date().toISOString(),
        },
      ]
      qc.setQueryData(['records'], { records: next, count: next.length }, { updatedAt: Date.now() })
    }
    try {
      const payload = JSON.stringify({ key: key0, value: value0, collection: collection0 })
      let res = await api<{ record?: { durable?: boolean }; throttle?: { retryAfterSecs?: number } }>('/api/dashboard/records', {
        method: 'POST',
        body: payload,
      })
      // durable:false means the Telegram pin hasn't landed YET (throttle
      // window / chain race). The server now waits out short windows itself
      // (bounded ≤8s), so a false here means "still contested" — re-try the
      // idempotent upsert with SHORT escalating waits (2s/4s/6s ≈ 12s total).
      // The old 12s×4 cadence (48s+ of sleeping) WAS the ">60s save" UX.
      const retryWaits = [2000, 4000, 6000]
      for (let i = 0; res.record?.durable === false && i < retryWaits.length; i++) {
        // throttle-hint-aware backoff (see durableRetryWaitMs): a blind retry
        // into a live Telegram window re-violates and extends it.
        await new Promise((r) => setTimeout(r, durableRetryWaitMs(retryWaits[i], res)))
        try {
          res = await api<{ record?: { durable?: boolean }; throttle?: { retryAfterSecs?: number } }>('/api/dashboard/records', {
            method: 'POST',
            body: payload,
          })
        } catch {
          break
        }
      }
      if (res.record?.durable === false) {
        toast.warning('Saved locally — Telegram sync pending', {
          description: 'The record is stored on this server but not yet backed up. It will sync automatically.',
        })
      } else {
        toast.success(record ? 'Record updated' : 'Record created')
      }
      qc.invalidateQueries({ queryKey: ['stats'] })
      qc.invalidateQueries({ queryKey: ['logs'] })
      qc.invalidateQueries({ queryKey: ['collections'] })
      onOpenChange(false)
    } catch (err) {
      // Rollback the optimistic echo to the exact snapshot.
      if (before) qc.setQueryData(['records'], before, { updatedAt: Date.now() })
      toast.error(err instanceof Error ? err.message : 'Save failed')
    } finally {
      setSaving(false)
    }
  }

  return (
    <>
      <DialogHeader>
        <DialogTitle className="text-zinc-100">{record ? 'Edit key' : 'New key'}</DialogTitle>
        <DialogDescription className="text-zinc-500">
          Stored as typed JSON. Writes mirror to Telegram instantly.
        </DialogDescription>
      </DialogHeader>

      <div className="space-y-4 py-1">
        <div className="grid grid-cols-2 gap-3">
          <div className="space-y-1.5">
            <Label className="text-xs text-zinc-400">Key</Label>
            <Input
              value={key}
              onChange={(e) => setKey(e.target.value)}
              placeholder="coins"
              className="h-9 rounded-md border-zinc-800 bg-[#0c0c0f] font-mono text-[13px] text-zinc-200 placeholder:text-zinc-600"
              disabled={!!record}
            />
          </div>
          <div className="space-y-1.5">
            <Label className="text-xs text-zinc-400">Collection</Label>
            <Select value={collection} onValueChange={setCollection} disabled={!!record}>
              <SelectTrigger className="h-9 rounded-md border-zinc-800 bg-[#0c0c0f] font-mono text-[13px] text-zinc-200">
                <SelectValue />
              </SelectTrigger>
              <SelectContent className="border-zinc-800 bg-[#101013]">
                {collections.map((c) => (
                  <SelectItem key={c.id} value={c.name} className="font-mono text-[13px]">
                    {c.name}
                  </SelectItem>
                ))}
                {!collections.some((c) => c.name === 'default') && (
                  <SelectItem value="default" className="font-mono text-[13px]">default</SelectItem>
                )}
              </SelectContent>
            </Select>
          </div>
        </div>

        <div className="grid grid-cols-2 gap-3">
          <div className="space-y-1.5">
            <Label className="text-xs text-zinc-400">Type</Label>
            <Select value={type} onValueChange={changeType}>
              <SelectTrigger className="h-9 rounded-md border-zinc-800 bg-[#0c0c0f] font-mono text-[13px] text-zinc-200">
                <SelectValue />
              </SelectTrigger>
              <SelectContent className="border-zinc-800 bg-[#101013]">
                {TYPES.map((t) => (
                  <SelectItem key={t} value={t} className="font-mono text-[13px]">{t}</SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
          <div className="flex items-end justify-end pb-1">
            <TypeBadge type={type} className="text-[11px]" />
          </div>
        </div>

        <div className="space-y-1.5">
          <div className="flex items-center justify-between">
            <Label className="text-xs text-zinc-400">Value</Label>
            <div className="flex items-center gap-1.5">
              <Button
                type="button"
                variant="ghost"
                size="sm"
                onClick={formatJson}
                className="h-6 rounded-md px-2 font-mono text-[11px] text-zinc-500 hover:bg-zinc-800/40 hover:text-zinc-200"
                title="Pretty-print the value when it parses as JSON"
              >
                <Braces className="size-3" /> Format JSON
              </Button>
              <Button
                type="button"
                variant="ghost"
                size="sm"
                onClick={() => void copyValue()}
                className="h-6 rounded-md px-2 font-mono text-[11px] text-zinc-500 hover:bg-zinc-800/40 hover:text-zinc-200"
              >
                <Copy className="size-3" /> Copy
              </Button>
            </div>
          </div>
          <Textarea
            value={rawValue}
            onChange={(e) => onValueChange(e.target.value)}
            placeholder={type === 'string' ? '500' : type === 'boolean' ? 'true' : type === 'object' ? '{\n  "name": "alice"\n}' : '[]'}
            className="min-h-48 rounded-md border-zinc-800 bg-[#0c0c0f] font-mono text-[13px] text-zinc-200 placeholder:text-zinc-700 focus-visible:ring-emerald-400/20"
          />
          <p className="text-[11px] text-zinc-600">
            {type === 'object' || type === 'array' ? 'Valid JSON required.' : type === 'number' ? 'Numeric value.' : type === 'boolean' ? 'true or false.' : 'Plain text.'}
          </p>
        </div>
      </div>

      <DialogFooter>
        <Button variant="ghost" onClick={() => onOpenChange(false)} disabled={saving} className="text-zinc-400 hover:bg-zinc-800/40 hover:text-zinc-100">
          Cancel
        </Button>
        <Button onClick={save} disabled={saving} className="bg-emerald-500 text-emerald-950 hover:bg-emerald-400">
          {saving ? <Loader2 className="size-4 animate-spin" /> : <Save className="size-4" />}
          {record ? 'Save changes' : 'Create key'}
        </Button>
      </DialogFooter>
    </>
  )
}

function formatForEditor(value: unknown, type: string): string {
  if (type === 'object' || type === 'array') return JSON.stringify(value, null, 2)
  return String(value)
}

function parseForStorage(raw: string, type: string): unknown {
  switch (type) {
    case 'number':
      return Number(raw)
    case 'boolean':
      return raw.trim() === 'true'
    case 'object': {
      try {
        return JSON.parse(raw)
      } catch {
        return {}
      }
    }
    case 'array': {
      try {
        return JSON.parse(raw)
      } catch {
        return []
      }
    }
    default:
      return raw
  }
}

function coerceToType(cur: string, next: string): string {
  const parsed = parseForStorage(cur, next === 'string' ? 'string' : next)
  return formatForEditor(parsed, next)
}
