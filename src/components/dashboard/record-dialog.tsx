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
import { Loader2, Save } from 'lucide-react'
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
      <DialogContent className="sm:max-w-lg">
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

  function buildValue(): unknown {
    return parseForStorage(rawValue, type)
  }

  async function save() {
    if (!key.trim()) {
      toast.error('Key is required')
      return
    }
    setSaving(true)
    // V6 optimistic echo — the record appears in the database tab instantly.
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
        <DialogTitle>{record ? 'Edit record' : 'New record'}</DialogTitle>
        <DialogDescription>
          Stored as typed JSON. Writes mirror to Telegram instantly.
        </DialogDescription>
      </DialogHeader>

        <div className="space-y-4 py-2">
          <div className="grid grid-cols-2 gap-3">
            <div className="space-y-1.5">
              <Label className="text-xs">Key</Label>
              <Input
                value={key}
                onChange={(e) => setKey(e.target.value)}
                placeholder="coins"
                className="font-mono text-sm h-9"
                disabled={!!record}
              />
            </div>
            <div className="space-y-1.5">
              <Label className="text-xs">Collection</Label>
              <Select value={collection} onValueChange={setCollection} disabled={!!record}>
                <SelectTrigger className="h-9 font-mono text-sm">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {collections.map((c) => (
                    <SelectItem key={c.id} value={c.name} className="font-mono text-sm">
                      {c.name}
                    </SelectItem>
                  ))}
                  {!collections.some((c) => c.name === 'default') && (
                    <SelectItem value="default">default</SelectItem>
                  )}
                </SelectContent>
              </Select>
            </div>
          </div>

          <div className="space-y-1.5">
            <div className="flex items-center justify-between">
              <Label className="text-xs">Type</Label>
              <TypeBadge type={type} />
            </div>
            <Select value={type} onValueChange={changeType}>
              <SelectTrigger className="h-9">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {TYPES.map((t) => (
                  <SelectItem key={t} value={t} className="font-mono text-sm">{t}</SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>

          <div className="space-y-1.5">
            <Label className="text-xs">Value</Label>
            <Textarea
              value={rawValue}
              onChange={(e) => setRawValue(e.target.value)}
              placeholder={type === 'string' ? '500' : type === 'boolean' ? 'true' : type === 'object' ? '{\n  "name": "alice"\n}' : '[]'}
              className="font-mono text-sm min-h-[120px] resize-y"
            />
            <p className="text-[11px] text-muted-foreground/70">
              {type === 'object' || type === 'array' ? 'Valid JSON required.' : type === 'number' ? 'Numeric value.' : type === 'boolean' ? 'true or false.' : 'Plain text.'}
            </p>
          </div>
        </div>

        <DialogFooter>
          <Button variant="ghost" onClick={() => onOpenChange(false)} disabled={saving}>
            Cancel
          </Button>
          <Button onClick={save} disabled={saving} className="bg-primary hover:bg-primary/90 text-primary-foreground">
            {saving ? <Loader2 className="size-4 animate-spin" /> : <Save className="size-4" />}
            {record ? 'Save changes' : 'Create record'}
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
