'use client'

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useParams } from 'next/navigation'
import { useQuery } from '@tanstack/react-query'
import { Button } from '@/components/ui/button'
import { Progress } from '@/components/ui/progress'
import { AlertTriangle, CheckCircle2, Download, Loader2, RefreshCw, ShieldCheck } from 'lucide-react'

/**
 * /dl/[id] — the Option-2 reassembly page: ONE link that downloads a
 * chunked Telegram-backed file entirely in the browser.
 *
 * Flow (all client-side after the initial manifest fetch):
 *   1. GET /f/[id]/manifest — the tiny JSON "master link" (filename, size,
 *      chunk count, per-chunk sha256 + URLs).
 *   2. Fetch the chunks in parallel (bounded concurrency — 5 at a time) via
 *      the per-part proxy; the Telegram session never leaves the server.
 *   3. Verify every chunk's sha256 (Web Crypto) — a corrupted part is
 *      re-fetched automatically, once; persistent failures stop the
 *      assembly with an exact per-part error.
 *   4. `new Blob(parts)` → object URL → single file save. The user also
 *      gets a manual "Save file" button (some browsers gate programmatic
 *      downloads behind a user gesture).
 */

interface PartRef {
  index: number
  bytes: number
  checksum: string | null
  url: string
}

interface Manifest {
  v: number
  assembly: 'client'
  blobId: string
  filename: string | null
  mimeType: string | null
  size: number
  chunkSize: number
  totalChunks: number
  checksum: string | null
  parts: PartRef[]
}

const CONCURRENCY = 5

type DlState = 'idle' | 'downloading' | 'assembling' | 'done' | 'failed'

/** The full UI phase: query-derived resting states + download lifecycle. */
type Phase = 'loading' | 'ready' | 'downloading' | 'assembling' | 'done' | 'error' | 'notfound'

function fmtBytes(n: number): string {
  if (n < 1024) return `${n} B`
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`
  if (n < 1024 * 1024 * 1024) return `${(n / 1024 / 1024).toFixed(1)} MB`
  return `${(n / 1024 / 1024 / 1024).toFixed(2)} GB`
}

async function sha256Hex(buf: ArrayBuffer): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', buf)
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('')
}

export default function DownloadPage() {
  const params = useParams<{ id: string }>()
  const id = params?.id ?? ''

  const [dlState, setDlState] = useState<DlState>('idle')
  const [dlError, setDlError] = useState('')
  const [doneParts, setDoneParts] = useState(0)
  const [doneBytes, setDoneBytes] = useState(0)
  const [verifiedParts, setVerifiedParts] = useState(0)
  const [speed, setSpeed] = useState(0)
  const [objectUrl, setObjectUrl] = useState<string | null>(null)

  const speedWindow = useRef<{ at: number; bytes: number }[]>([])
  const objectUrlRef = useRef<string | null>(null)

  // Revoke the object URL when the page unloads.
  useEffect(() => {
    return () => {
      if (objectUrlRef.current) URL.revokeObjectURL(objectUrlRef.current)
    }
  }, [])

  // The manifest is the ONE server round trip before everything moves
  // client-side (React Query: cached, retryable, no effect-setState).
  const {
    data: manifest,
    isLoading: manifestLoading,
    error: manifestError,
    refetch: refetchManifest,
  } = useQuery<Manifest, Error>({
    queryKey: ['dl-manifest', id],
    enabled: !!id,
    retry: 1,
    staleTime: 60_000,
    queryFn: async () => {
      const res = await fetch(`/f/${encodeURIComponent(id)}/manifest`)
      if (!res.ok) {
        if (res.status === 404) {
          const err = new Error('File not found.') as Error & { notFound?: boolean }
          err.notFound = true
          throw err
        }
        throw new Error(`Manifest fetch failed (HTTP ${res.status})`)
      }
      const m = (await res.json()) as Manifest
      if (!m || m.assembly !== 'client' || !Array.isArray(m.parts) || m.parts.length === 0) {
        throw new Error('Malformed manifest')
      }
      return m
    },
  })

  const notFound =
    !!manifestError && (manifestError as Error & { notFound?: boolean }).notFound === true

  // The resting phase derives straight from the query (no state mirroring);
  // the download lifecycle only takes over after a user click.
  const phase: Phase =
    dlState === 'done' || dlState === 'failed'
      ? dlState === 'done'
        ? 'done'
        : 'error'
      : dlState === 'downloading' || dlState === 'assembling'
        ? dlState
        : manifestLoading
          ? 'loading'
          : manifest
            ? 'ready'
            : notFound
              ? 'notfound'
              : manifestError
                ? 'error'
                : 'loading'

  const startDownload = useCallback(async () => {
    if (!manifest) return
    setDlState('downloading')
    setDlError('')
    setDoneParts(0)
    setDoneBytes(0)
    setVerifiedParts(0)
    setSpeed(0)
    speedWindow.current = []

    const startedAt = performance.now()
    const buffers: (ArrayBuffer | null)[] = new Array(manifest.parts.length).fill(null)
    let failures: string[] = []

    const noteBytes = (n: number) => {
      const now = performance.now()
      speedWindow.current.push({ at: now, bytes: n })
      // rolling 3s window
      while (speedWindow.current.length > 0 && now - speedWindow.current[0].at > 3000) {
        speedWindow.current.shift()
      }
      const total = speedWindow.current.reduce((a, b) => a + b.bytes, 0)
      const span = speedWindow.current.length
        ? (now - speedWindow.current[0].at) / 1000
        : 1
      setSpeed(span > 0 ? total / span : 0)
    }

    const fetchOne = async (part: PartRef, allowRetry: boolean): Promise<boolean> => {
      try {
        const res = await fetch(part.url)
        if (!res.ok) throw new Error(`HTTP ${res.status}`)
        const buf = await res.arrayBuffer()
        if (buf.byteLength !== part.bytes) {
          throw new Error(`size mismatch (${buf.byteLength} ≠ ${part.bytes})`)
        }
        if (part.checksum) {
          const digest = await sha256Hex(buf)
          if (digest !== part.checksum) {
            throw new Error('checksum mismatch')
          }
          setVerifiedParts((v) => v + 1)
        }
        buffers[manifest.parts.findIndex((p) => p.index === part.index)] = buf
        setDoneParts((v) => v + 1)
        setDoneBytes((v) => v + part.bytes)
        noteBytes(part.bytes)
        return true
      } catch (e) {
        if (allowRetry) {
          // One automatic retry (transient Telegram/proxy hiccup), then fail.
          return fetchOne(part, false)
        }
        failures.push(`part ${part.index}: ${e instanceof Error ? e.message : String(e)}`)
        return false
      }
    }

    // Bounded-parallel pool over the parts, in manifest order.
    let cursor = 0
    const workers = Array.from({ length: Math.min(CONCURRENCY, manifest.parts.length) }, async () => {
      while (cursor < manifest.parts.length) {
        const part = manifest.parts[cursor++]
        await fetchOne(part, true)
      }
    })
    await Promise.all(workers)

    if (failures.length > 0) {
      setDlError(`Some chunks failed to download: ${failures.slice(0, 5).join('; ')}${failures.length > 5 ? ` (+${failures.length - 5} more)` : ''}`)
      setDlState('failed')
      return
    }

    setDlState('assembling')
    const blob = new Blob(
      buffers.map((b) => new Uint8Array(b as ArrayBuffer)),
      { type: manifest.mimeType || 'application/octet-stream' },
    )
    const url = URL.createObjectURL(blob)
    setObjectUrl(url)
    objectUrlRef.current = url
    setDlState('done')

    // Attempt the save automatically — the page visit is the user gesture.
    const a = document.createElement('a')
    a.href = url
    a.download = manifest.filename || id
    document.body.appendChild(a)
    a.click()
    a.remove()

    void startedAt
  }, [manifest, id])

  const saveAgain = useCallback(() => {
    if (!objectUrl || !manifest) return
    const a = document.createElement('a')
    a.href = objectUrl
    a.download = manifest.filename || id
    document.body.appendChild(a)
    a.click()
    a.remove()
  }, [objectUrl, manifest, id])

  const progressPct = useMemo(() => {
    if (!manifest) return 0
    if (phase === 'done' || phase === 'assembling') return 100
    return manifest.size > 0 ? Math.min(100, (doneBytes / manifest.size) * 100) : 0
  }, [manifest, doneBytes, phase])

  const etaSec = useMemo(() => {
    if (speed <= 0 || !manifest) return null
    const remaining = manifest.size - doneBytes
    if (remaining <= 0) return null
    return remaining / speed
  }, [speed, manifest, doneBytes])

  const filename = manifest?.filename || id || 'file'

  return (
    <main className="min-h-screen bg-background text-foreground flex flex-col">
      <div className="flex-1 flex items-center justify-center p-4 sm:p-6">
        <div className="w-full max-w-lg rounded-2xl border bg-card text-card-foreground shadow-sm p-6 sm:p-8 flex flex-col gap-6">
          <div className="flex items-start gap-3">
            <div className="mt-0.5 rounded-lg bg-primary/10 p-2">
              {phase === 'done' ? (
                <CheckCircle2 className="size-6 text-primary" aria-hidden />
              ) : phase === 'loading' ? (
                <Loader2 className="size-6 animate-spin text-primary" aria-hidden />
              ) : (
                <Download className="size-6 text-primary" aria-hidden />
              )}
            </div>
            <div className="min-w-0">
              <h1 className="text-lg font-semibold leading-tight truncate" title={filename}>
                {phase === 'notfound' ? 'File not found' : filename}
              </h1>
              {manifest && (
                <p className="text-sm text-muted-foreground mt-0.5">
                  {fmtBytes(manifest.size)} · {manifest.totalChunks} chunk
                  {manifest.totalChunks === 1 ? '' : 's'} · {fmtBytes(manifest.chunkSize)} each
                </p>
              )}
              <p className="text-xs text-muted-foreground mt-1">
                OnyxBase V7 Ignis · client-side reassembly (manifest + parallel chunks)
              </p>
            </div>
          </div>

          {phase === 'loading' && (
            <p className="text-sm text-muted-foreground" role="status">
              Fetching the file manifest…
            </p>
          )}

          {phase === 'notfound' && (
            <p className="text-sm text-muted-foreground">
              This file does not exist, is not public, or has not finished uploading. Check the
              link and try again.
            </p>
          )}

          {phase === 'ready' && (
            <>
              <p className="text-sm text-muted-foreground">
                This file is stored as {manifest?.totalChunks} Telegram-backed chunk
                {manifest?.totalChunks === 1 ? '' : 's'}. It will be downloaded in parallel,
                verified chunk-by-chunk, and saved as one file — entirely in your browser.
              </p>
              <Button onClick={() => void startDownload()} size="lg" className="h-12 text-base">
                <Download className="size-5" aria-hidden />
                Download file
              </Button>
            </>
          )}

          {(phase === 'downloading' || phase === 'assembling') && (
            <div className="flex flex-col gap-2" role="status" aria-live="polite">
              <Progress value={progressPct} className="h-2" />
              <div className="flex items-center justify-between text-sm text-muted-foreground tabular-nums">
                <span>
                  {doneParts}/{manifest?.totalChunks ?? 0} chunks · {fmtBytes(doneBytes)}
                  {manifest ? ` / ${fmtBytes(manifest.size)}` : ''}
                </span>
                <span>
                  {phase === 'assembling'
                    ? 'Assembling…'
                    : etaSec != null && etaSec > 0
                      ? `~${Math.ceil(etaSec)}s left`
                      : ''}
                </span>
              </div>
              <div className="flex items-center justify-between text-xs text-muted-foreground tabular-nums">
                <span>{fmtBytes(speed)}/s</span>
                <span className="inline-flex items-center gap-1">
                  <ShieldCheck className="size-3.5" aria-hidden />
                  {verifiedParts}/{manifest?.totalChunks ?? 0} verified
                </span>
              </div>
            </div>
          )}

          {phase === 'done' && (
            <div className="flex flex-col gap-3">
              <p className="text-sm text-muted-foreground flex items-center gap-2">
                <CheckCircle2 className="size-4 text-primary shrink-0" aria-hidden />
                All {manifest?.totalChunks} chunks verified. The file was saved
                {manifest?.filename ? ` as “${manifest.filename}”` : ''}.
              </p>
              <Button onClick={saveAgain} variant="outline" size="lg" className="h-12">
                <Download className="size-5" aria-hidden />
                Save file again
              </Button>
              <p className="text-xs text-muted-foreground">
                Didn&apos;t start automatically? Use the button above (some browsers require a
                click for downloads).
              </p>
            </div>
          )}

          {phase === 'error' && (
            <div className="flex flex-col gap-3" role="alert">
              <p className="text-sm text-destructive flex items-start gap-2">
                <AlertTriangle className="size-4 shrink-0 mt-0.5" aria-hidden />
                <span className="min-w-0 break-words">
                  {dlState === 'failed' ? dlError : manifestError?.message || 'Download failed.'}
                </span>
              </p>
              <div className="flex gap-2">
                <Button onClick={() => void startDownload()} variant="outline" className="h-11">
                  <RefreshCw className="size-4" aria-hidden />
                  Retry download
                </Button>
                <Button
                  onClick={() => void refetchManifest()}
                  variant="ghost"
                  className="h-11"
                >
                  Reload manifest
                </Button>
              </div>
            </div>
          )}
        </div>
      </div>

      <footer className="border-t py-4 px-6 text-center text-xs text-muted-foreground">
        OnyxBase — Telegram-backed storage · chunked downloads reassembled client-side
      </footer>
    </main>
  )
}
