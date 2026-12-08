'use client'

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import {
  AlertCircle,
  ChevronLeft,
  ChevronRight,
  Copy,
  Download,
  Eye,
  FileArchive,
  FileAudio,
  FileCode,
  FileImage,
  FileText,
  File as FileGeneric,
  FileIcon,
  FileVideo,
  HardDrive,
  Loader2,
  Lock,
  MoreHorizontal,
  RefreshCw,
  Search,
  Timer,
  Trash2,
  Unlock,
  Upload,
} from 'lucide-react'
import { useApi, type FileView } from '@/lib/api'
import { useOnyxBase } from '@/lib/store'
import { uploadFileResilient } from '@/lib/upload-client'
import { Button } from '@/components/ui/button'
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/components/ui/alert-dialog'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Switch } from '@/components/ui/switch'
import { PageHeader } from './shell'
import { EmptyState, PanelHeader, Td, formatBytes, timeAgo, durableRetryWaitMs } from './shared'
import { usePager } from './record-table'
import { toast } from 'sonner'
import { cn } from '@/lib/utils'

/* ═══════════════════════════════════════════════════════════════════════════
   FILES — the storage manager (dark database platform design).

   Upload pipeline (kept exactly as the v7 backend expects):
   • ≤ 8 MB → single-shot multipart POST /api/files
   • > 8 MB → stateless chunked protocol init → chunk×N → complete, with
     per-chunk retries + abort cleanup — all inside upload-client.ts
     (`uploadFileResilient`; progress + AbortSignal driven from here).
   • DELETE /api/files/[id] → { deleted, durable } — durable:false is
     surfaced honestly as a "sync pending" warning toast, same as the KV
     views' durable retry loop.
   • POST /api/files/[id]/link → Telegram direct URL (revoked by Telegram
     after ~1h) + our permanent proxyUrl. NEVER auto-refreshed (anti-spam).
   ═══════════════════════════════════════════════════════════════════════════ */

/** Pick an icon based on the file's MIME type / extension. */
function iconForFile(name: string, mime: string) {
  const ext = name.split('.').pop()?.toLowerCase() ?? ''
  if (mime.startsWith('image/') || ['png', 'jpg', 'jpeg', 'gif', 'webp', 'svg', 'bmp', 'ico'].includes(ext))
    return FileImage
  if (mime.startsWith('video/') || ['mp4', 'mov', 'avi', 'mkv', 'webm', 'flv'].includes(ext))
    return FileVideo
  if (mime.startsWith('audio/') || ['mp3', 'wav', 'flac', 'ogg', 'm4a', 'aac'].includes(ext))
    return FileAudio
  if (['zip', 'rar', '7z', 'tar', 'gz', 'bz2', 'xz'].includes(ext))
    return FileArchive
  if (['js', 'ts', 'jsx', 'tsx', 'py', 'rb', 'go', 'rs', 'java', 'c', 'cpp', 'cs', 'php', 'sh', 'html', 'css', 'json', 'xml', 'yaml', 'yml'].includes(ext))
    return FileCode
  if (['txt', 'md', 'pdf', 'doc', 'docx', 'rtf'].includes(ext) || mime.startsWith('text/'))
    return FileText
  return FileIcon
}

/** Group a file into a broad family for the filter chips. */
function fileFamily(f: FileView): 'images' | 'video' | 'audio' | 'docs' | 'archives' | 'other' {
  const mime = f.mimeType || ''
  const ext = f.fileName.split('.').pop()?.toLowerCase() ?? ''
  if (mime.startsWith('image/') || ['png', 'jpg', 'jpeg', 'gif', 'webp', 'svg', 'bmp', 'ico'].includes(ext)) return 'images'
  if (mime.startsWith('video/') || ['mp4', 'mov', 'avi', 'mkv', 'webm', 'flv'].includes(ext)) return 'video'
  if (mime.startsWith('audio/') || ['mp3', 'wav', 'flac', 'ogg', 'm4a', 'aac'].includes(ext)) return 'audio'
  if (['zip', 'rar', '7z', 'tar', 'gz', 'bz2', 'xz'].includes(ext)) return 'archives'
  if (['txt', 'md', 'pdf', 'doc', 'docx', 'rtf', 'json', 'xml', 'yaml', 'yml'].includes(ext) || mime.startsWith('text/') || mime === 'application/pdf') return 'docs'
  return 'other'
}

const FAMILY_FILTERS = ['all', 'images', 'video', 'audio', 'docs', 'archives', 'other'] as const
type FamilyFilter = (typeof FAMILY_FILTERS)[number]

type SortField = 'name' | 'size' | 'date'
type SortDir = 'asc' | 'desc'

const MAX_FILE_SIZE = 2 * 1024 * 1024 * 1024 // 2 GB hard ceiling (app-side)

/* ─── On-demand Telegram link state machine (ported verbatim) ─────────────── */

type LinkState =
  | { status: 'idle' }
  | { status: 'loading' }
  | {
      status: 'ready'
      /** The raw Telegram cloud download URL (api.telegram.org/file/bot…). */
      url: string
      /** The proxied URL on our origin — permanent for public files. */
      proxyUrl: string
      expiresAt: number
      fileName: string
      isPublic: boolean
      revocable: boolean
    }
  | { status: 'revoking' }
  | { status: 'revoked'; fileName: string; isPublic: boolean }
  | { status: 'error'; message: string }

/** Format remaining seconds as M:SS (or H:MM:SS beyond an hour). */
function formatCountdown(secondsLeft: number): string {
  if (secondsLeft <= 0) return 'expired'
  const h = Math.floor(secondsLeft / 3600)
  const m = Math.floor((secondsLeft % 3600) / 60)
  const s = secondsLeft % 60
  if (h > 0) return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`
  return `${m}:${String(s).padStart(2, '0')}`
}

async function copyText(text: string, msg: string) {
  try {
    await navigator.clipboard.writeText(text)
    toast.success(msg)
  } catch {
    toast.error('Clipboard unavailable')
  }
}

/* ═══════════════════════════════════════════════════════════════════════════
   FilesView
   ═══════════════════════════════════════════════════════════════════════════ */

export function CloudStorageView() {
  const api = useApi()
  const apiKey = useOnyxBase((s) => s.apiKey)
  const qc = useQueryClient()

  /* ── Upload flow state ── */
  const fileInputRef = useRef<HTMLInputElement>(null)
  const [uploadOpen, setUploadOpen] = useState(false)
  const [selectedFile, setSelectedFile] = useState<File | null>(null)
  const [label, setLabel] = useState('')
  const [isPublic, setIsPublic] = useState(true)
  const [dragOver, setDragOver] = useState(false)
  const abortRef = useRef<AbortController | null>(null)
  // Live chunked-upload progress (bytes confirmed by the server).
  const [uploadProgress, setUploadProgress] = useState<{ sent: number; total: number; phase: string } | null>(null)

  /* ── Table state ── */
  const [search, setSearch] = useState('')
  const [family, setFamily] = useState<FamilyFilter>('all')
  const [sortField, setSortField] = useState<SortField>('date')
  const [sortDir, setSortDir] = useState<SortDir>('desc')

  /* ── Row action state ── */
  const [deleteTarget, setDeleteTarget] = useState<FileView | null>(null)
  const [previewTarget, setPreviewTarget] = useState<FileView | null>(null)

  /* ── On-demand link dialog state ── */
  const [linkTarget, setLinkTarget] = useState<FileView | null>(null)
  const [linkState, setLinkState] = useState<LinkState>({ status: 'idle' })
  const [secondsLeft, setSecondsLeft] = useState(0)

  /* ── Data ── */
  const { data, isLoading } = useQuery({
    queryKey: ['files'],
    queryFn: () => api<{ files: FileView[]; maxFileSize: number; maxFileUploadBytes: number }>('/api/files'),
  })
  const files = useMemo(() => data?.files ?? [], [data])
  const maxUploadBytes = data?.maxFileUploadBytes ?? 0
  const totalBytes = files.reduce((sum, f) => sum + f.size, 0)

  /* ── Client-side search + family filter + sort + 25/page ── */
  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase()
    let list = files
    if (q) list = list.filter((f) => f.fileName.toLowerCase().includes(q) || (f.label ?? '').toLowerCase().includes(q))
    if (family !== 'all') list = list.filter((f) => fileFamily(f) === family)
    const sorted = [...list]
    sorted.sort((a, b) => {
      let av: string | number
      let bv: string | number
      if (sortField === 'name') {
        av = a.fileName.toLowerCase()
        bv = b.fileName.toLowerCase()
      } else if (sortField === 'size') {
        av = a.size
        bv = b.size
      } else {
        av = new Date(a.createdAt).getTime()
        bv = new Date(b.createdAt).getTime()
      }
      const cmp = av < bv ? -1 : av > bv ? 1 : 0
      return sortDir === 'asc' ? cmp : -cmp
    })
    return sorted
  }, [files, search, family, sortField, sortDir])

  const rowKey = `${search}|${family}|${sortField}|${sortDir}`
  const { page, pageCount, setPage } = usePager(rowKey, filtered.length)
  const pageFiles = filtered.slice((page - 1) * 25, page * 25)

  function toggleSort(field: SortField) {
    if (sortField === field) setSortDir(sortDir === 'asc' ? 'desc' : 'asc')
    else {
      setSortField(field)
      setSortDir(field === 'name' ? 'asc' : 'desc')
    }
  }

  /* ── Upload mutation (resilient uploader — single-shot or chunked) ── */
  const uploadMutation = useMutation({
    mutationFn: async (opts: { file: File; label: string; isPublic: boolean }) => {
      // Cancel button support: an AbortController per upload attempt.
      abortRef.current = new AbortController()
      setUploadProgress({ sent: 0, total: opts.file.size, phase: 'init' })
      const res = await uploadFileResilient(apiKey, opts.file, {
        label: opts.label,
        isPublic: opts.isPublic,
        onProgress: (p) => {
          setUploadProgress({ sent: p.sentBytes, total: p.totalBytes, phase: p.phase })
        },
        signal: abortRef.current.signal,
      })
      return res
    },
    onSuccess: (res) => {
      toast.success(`Uploaded ${res.fileName} — use "Get link" to mint a download URL`)
      qc.invalidateQueries({ queryKey: ['files'] })
      qc.invalidateQueries({ queryKey: ['stats'] })
      resetUpload()
    },
    onError: (err: Error) => {
      // Aborted uploads are user intent, not failures — keep them quiet.
      if (!/cancel/i.test(err.message)) toast.error(err.message)
      setUploadProgress(null)
    },
  })

  function cancelUpload() {
    abortRef.current?.abort()
    resetUpload()
    toast.info('Upload cancelled')
  }

  function resetUpload() {
    setSelectedFile(null)
    setLabel('')
    setIsPublic(true)
    setUploadOpen(false)
    setUploadProgress(null)
    if (fileInputRef.current) fileInputRef.current.value = ''
  }

  function onFilesPicked(list: FileList | null) {
    if (!list || list.length === 0) return
    const f = list[0]
    if (f.size > MAX_FILE_SIZE) {
      toast.error(`File is ${(f.size / 1024 / 1024).toFixed(1)} MB — the 2 GB per-file limit was exceeded.`)
      return
    }
    if (maxUploadBytes && f.size > maxUploadBytes) {
      toast.error(`File is ${formatBytes(f.size)} — this server's current upload limit is ${formatBytes(maxUploadBytes)}.`)
      return
    }
    setSelectedFile(f)
    setUploadOpen(true)
  }

  /* ── Delete mutation: optimistic remove + rollback + durable handling ── */
  const [deleting, setDeleting] = useState(false)
  const confirmDelete = useCallback(async () => {
    const target = deleteTarget
    if (!target) return
    setDeleting(true)
    // Optimistic echo — row vanishes instantly; rolled back on failure.
    const before = qc.getQueryData<{ files: FileView[] }>(['files'])
    if (before) {
      qc.setQueryData(['files'], { ...before, files: before.files.filter((f) => f.id !== target.id) })
    }
    try {
      const url = `/api/files/${target.id}`
      let res = await api<{ deleted?: boolean; durable?: boolean; throttle?: { retryAfterSecs?: number } }>(url, { method: 'DELETE' })
      // durable:false = the Telegram pin hasn't landed yet. Retry the
      // idempotent delete with short escalating waits (2s/4s/6s), honoring
      // the server's throttle hint so we never retry INTO a live window.
      const retryWaits = [2000, 4000, 6000]
      for (let i = 0; res.durable === false && i < retryWaits.length; i++) {
        await new Promise((r) => setTimeout(r, durableRetryWaitMs(retryWaits[i], res)))
        try {
          res = await api<{ deleted?: boolean; durable?: boolean; throttle?: { retryAfterSecs?: number } }>(url, { method: 'DELETE' })
        } catch {
          break
        }
      }
      if (res.durable === false) {
        toast.warning(`Deleted ${target.fileName} locally — sync pending`, {
          description: 'The delete will propagate to the Telegram backup automatically.',
        })
      } else {
        toast.success(`Deleted ${target.fileName}`)
      }
      setDeleteTarget(null)
      qc.invalidateQueries({ queryKey: ['files'] })
      qc.invalidateQueries({ queryKey: ['stats'] })
      qc.invalidateQueries({ queryKey: ['logs'] })
    } catch (err) {
      if (before) qc.setQueryData(['files'], before)
      toast.error(err instanceof Error ? err.message : 'Delete failed')
    } finally {
      setDeleting(false)
    }
  }, [deleteTarget, api, qc])

  /* ── On-demand link flow (exact port of the state machine) ── */
  const fetchLink = useCallback(
    async (file: FileView, force: boolean) => {
      setLinkState({ status: 'loading' })
      try {
        const path = `/api/files/${file.id}/link${force ? '?force=1' : ''}`
        const res = await api<{
          url: string
          proxyUrl: string
          expiresAt: number
          expiresInSec: number
          revocable: boolean
          file: { fileName: string; isPublic: boolean }
        }>(path, { method: 'POST' })
        setLinkState({
          status: 'ready',
          url: res.url,
          proxyUrl: res.proxyUrl,
          expiresAt: res.expiresAt,
          fileName: res.file.fileName,
          isPublic: res.file.isPublic,
          revocable: res.revocable,
        })
        setSecondsLeft(Math.max(0, res.expiresInSec))
      } catch (err) {
        setLinkState({
          status: 'error',
          message: err instanceof Error ? err.message : 'Could not fetch a link from Telegram.',
        })
      }
    },
    [api],
  )

  const revokeLink = useCallback(
    async (file: FileView) => {
      setLinkState({ status: 'revoking' })
      try {
        await api<{ revoked: boolean; note: string }>(`/api/files/${file.id}/revoke`, { method: 'POST' })
        setLinkState({ status: 'revoked', fileName: file.fileName, isPublic: file.isPublic })
        setSecondsLeft(0)
        toast.success('Link revoked — cached URL dropped. Tap "Get link" to mint a new one.')
        qc.invalidateQueries({ queryKey: ['files'] })
      } catch (err) {
        setLinkState({
          status: 'error',
          message: err instanceof Error ? err.message : 'Could not revoke the link.',
        })
      }
    },
    [api, qc],
  )

  const openLinkDialog = useCallback(
    (file: FileView) => {
      setLinkTarget(file)
      void fetchLink(file, false)
    },
    [fetchLink],
  )

  const closeLinkDialog = useCallback(() => {
    setLinkTarget(null)
    setLinkState({ status: 'idle' })
    setSecondsLeft(0)
  }, [])

  // Live countdown ticker while a link is ready.
  useEffect(() => {
    if (linkState.status !== 'ready') return
    const tick = () => {
      const remaining = Math.max(0, Math.floor((linkState.expiresAt - Date.now()) / 1000))
      setSecondsLeft(remaining)
    }
    tick()
    const interval = setInterval(tick, 1000)
    return () => clearInterval(interval)
  }, [linkState])

  /* ── Header summary chips ── */
  const summaryChip = `${files.length} file${files.length === 1 ? '' : 's'} · ${formatBytes(totalBytes)} used`
  const limitChip = maxUploadBytes ? `upload limit ${formatBytes(maxUploadBytes)}` : 'limit —'

  return (
    <div>
      <PageHeader
        title="Files"
        description="Telegram-backed object storage — every file is mirrored to your storage chat and served via on-demand links."
        actions={
          <Button
            size="sm"
            onClick={() => fileInputRef.current?.click()}
            className="h-8 bg-emerald-500 text-emerald-950 hover:bg-emerald-400"
          >
            <Upload className="size-3.5" /> Upload
          </Button>
        }
      />

      {/* Hidden native file input — accepts everything. */}
      <input
        ref={fileInputRef}
        type="file"
        className="hidden"
        onChange={(e) => onFilesPicked(e.target.files)}
      />

      {/* ── The files panel ── */}
      <div
        className="panel relative"
        onDragOver={(e) => {
          e.preventDefault()
          setDragOver(true)
        }}
        onDragLeave={() => setDragOver(false)}
        onDrop={(e) => {
          e.preventDefault()
          setDragOver(false)
          onFilesPicked(e.dataTransfer.files)
        }}
      >
        {/* Dropzone overlay — dashed emerald panel appears while dragging over
            the whole table area. */}
        {dragOver && (
          <div className="absolute inset-0 z-20 flex flex-col items-center justify-center gap-2 rounded-[0.5rem] border-2 border-dashed border-emerald-400/60 bg-[#09090b]/90">
            <Upload className="size-6 text-emerald-400" />
            <p className="text-sm font-medium text-zinc-100">Drop to upload</p>
            <p className="font-mono text-[11px] text-zinc-500">
              any file type · up to {maxUploadBytes ? formatBytes(maxUploadBytes) : '2 GB'}
            </p>
          </div>
        )}

        <PanelHeader
          title="Objects"
          meta={
            <>
              <span className="font-mono">{summaryChip}</span>
              <span className="text-zinc-700">·</span>
              <span className="font-mono">{limitChip}</span>
            </>
          }
          actions={
            <div className="flex items-center gap-2">
              {/* Search */}
              <div className="relative">
                <Search className="pointer-events-none absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-zinc-600" />
                <input
                  value={search}
                  onChange={(e) => setSearch(e.target.value)}
                  placeholder="Search files…"
                  className="h-7 w-44 rounded-md border border-zinc-800 bg-[#0c0c0f] pl-8 pr-2 font-mono text-[12px] text-zinc-200 placeholder:text-zinc-600 focus:border-emerald-400/40 focus:outline-none"
                />
              </div>
              {/* Sort */}
              <DropdownSort
                sortField={sortField}
                sortDir={sortDir}
                onSort={(f, d) => {
                  setSortField(f)
                  setSortDir(d)
                }}
              />
            </div>
          }
        />

        {/* Family filter chips */}
        <div className="flex flex-wrap items-center gap-1.5 border-b border-zinc-800/60 px-4 py-2">
          {FAMILY_FILTERS.map((f) => (
            <button
              key={f}
              onClick={() => setFamily(f)}
              className={cn(
                'h-6 rounded-full border px-2.5 font-mono text-[10px] uppercase tracking-wide transition-colors',
                family === f
                  ? 'border-emerald-400/40 bg-emerald-400/10 text-emerald-400'
                  : 'border-zinc-800 text-zinc-500 hover:border-zinc-700 hover:text-zinc-300',
              )}
              aria-pressed={family === f}
            >
              {f}
            </button>
          ))}
        </div>

        {/* ── The file table ── */}
        {isLoading ? (
          <div className="grid place-items-center py-16">
            <Loader2 className="size-5 animate-spin text-zinc-500" />
          </div>
        ) : pageFiles.length === 0 ? (
          <EmptyState
            icon={<HardDrive className="size-5" />}
            title={search || family !== 'all' ? 'No matches' : 'No files stored yet'}
            hint={
              search || family !== 'all'
                ? 'Try a different search term or type filter.'
                : 'Upload your first file — it will be mirrored to your Telegram storage chat.'
            }
            action={
              !search && family === 'all' && (
                <Button size="sm" onClick={() => fileInputRef.current?.click()} className="bg-emerald-500 text-emerald-950 hover:bg-emerald-400">
                  <Upload className="size-3.5" /> Upload file
                </Button>
              )
            }
          />
        ) : (
          <>
            <div className="max-h-[calc(100vh-24rem)] overflow-auto scroll-slim overscroll-contain">
              <table className="w-full border-collapse">
                <thead className="sticky top-0 z-10 bg-[#0c0c0f]">
                  <tr className="border-b border-zinc-800">
                    <FileTh label="File" field="name" sortField={sortField} sortDir={sortDir} onToggleSort={toggleSort} className="w-[26%] min-w-44" />
                    <th className="h-9 px-3 text-left align-middle text-[11px] font-medium uppercase tracking-wider text-zinc-500">
                      Type
                    </th>
                    <FileTh label="Size" field="size" sortField={sortField} sortDir={sortDir} onToggleSort={toggleSort} className="w-24" />
                    <FileTh label="Uploaded" field="date" sortField={sortField} sortDir={sortDir} onToggleSort={toggleSort} className="w-24 hidden sm:table-cell" />
                    <th className="h-9 w-20 px-3 text-left align-middle text-[11px] font-medium uppercase tracking-wider text-zinc-500 hidden lg:table-cell">
                      Downloads
                    </th>
                    <th className="h-9 w-10 px-3 align-middle text-[11px] font-medium uppercase tracking-wider text-zinc-500" aria-label="Row actions" />
                  </tr>
                </thead>
                <tbody>
                  {pageFiles.map((f) => {
                    const Icon = iconForFile(f.fileName, f.mimeType)
                    return (
                      <tr key={f.id} className="group border-b border-zinc-800/60 transition-colors hover:bg-zinc-900/50">
                        <Td className="max-w-0">
                          <div className="flex items-center gap-2.5">
                            <span className="grid size-7 shrink-0 place-items-center rounded border border-zinc-800 bg-zinc-900/60">
                              <Icon className="size-3.5 text-zinc-400 group-hover:text-zinc-200" />
                            </span>
                            <span className="min-w-0 flex-1">
                              <span className="flex items-center gap-1.5">
                                <span className="truncate font-mono text-[13px] font-medium text-zinc-200">{f.fileName}</span>
                                {f.isPublic ? (
                                  <Unlock className="size-3 shrink-0 text-zinc-600" aria-label="public file" />
                                ) : (
                                  <Lock className="size-3 shrink-0 text-zinc-600" aria-label="private file" />
                                )}
                              </span>
                              {f.label && (
                                <span className="mt-0.5 block truncate font-mono text-[10px] text-zinc-600">{f.label}</span>
                              )}
                            </span>
                          </div>
                        </Td>
                        <Td className="max-w-0">
                          <div className="flex items-center gap-1.5">
                            <span className="truncate font-mono text-[12px] text-zinc-500">{f.mimeType || 'unknown'}</span>
                            {f.storageMode === 'custom' && (
                              <span
                                className="shrink-0 rounded border border-sky-400/25 bg-sky-400/10 px-1 py-px font-mono text-[9px] uppercase text-sky-400"
                                title="Stored on your own custom Telegram bot"
                              >
                                custom
                              </span>
                            )}
                          </div>
                        </Td>
                        <Td className="font-mono text-[13px] tabular text-zinc-300">{formatBytes(f.size)}</Td>
                        <Td className="hidden font-mono text-[12px] tabular text-zinc-500 sm:table-cell">{timeAgo(f.createdAt)}</Td>
                        <Td className="hidden font-mono text-[13px] tabular text-zinc-400 lg:table-cell">
                          {f.downloads}
                        </Td>
                        <Td className="text-right">
                          <FileRowActions
                            file={f}
                            onPreview={() => setPreviewTarget(f)}
                            onGetLink={() => openLinkDialog(f)}
                            onDelete={() => setDeleteTarget(f)}
                          />
                        </Td>
                      </tr>
                    )
                  })}
                </tbody>
              </table>
            </div>

            {/* Compact pager footer */}
            <div className="flex items-center justify-between gap-3 border-t border-zinc-800 px-4 py-2">
              <span className="font-mono text-[11px] tabular text-zinc-500">
                files {filtered.length === 0 ? 0 : (page - 1) * 25 + 1}–{Math.min(page * 25, filtered.length)} of {filtered.length}
              </span>
              <div className="flex items-center gap-1">
                <Button
                  variant="outline"
                  size="icon"
                  className="size-7 border-zinc-800 bg-transparent"
                  disabled={page <= 1}
                  onClick={() => setPage(page - 1)}
                  aria-label="Previous page"
                >
                  <ChevronLeft className="size-3.5" />
                </Button>
                <span className="px-1 font-mono text-[11px] tabular text-zinc-500">
                  {page}/{Math.max(pageCount, 1)}
                </span>
                <Button
                  variant="outline"
                  size="icon"
                  className="size-7 border-zinc-800 bg-transparent"
                  disabled={page >= pageCount}
                  onClick={() => setPage(page + 1)}
                  aria-label="Next page"
                >
                  <ChevronRight className="size-3.5" />
                </Button>
              </div>
            </div>
          </>
        )}
      </div>

      <p className="mt-3 font-mono text-[11px] text-zinc-600">
        Telegram-backed storage · download links are minted on demand and expire after ~1 hour · public files also get a permanent /f/ proxy URL
      </p>

      {/* ── Upload confirm dialog ── */}
      <Dialog open={uploadOpen} onOpenChange={(o) => { if (!o) resetUpload() }}>
        <DialogContent className="border-zinc-800 bg-[#101013] sm:max-w-md">
          <DialogHeader>
            <DialogTitle className="text-zinc-100">Upload file</DialogTitle>
            <DialogDescription className="text-zinc-500">
              The file is streamed to your Telegram storage chat and indexed. Use "Get link" afterwards to mint a download URL.
            </DialogDescription>
          </DialogHeader>
          {selectedFile && (
            <div className="space-y-4">
              <div className="panel-sub p-3">
                <div className="flex items-center gap-2">
                  {(() => {
                    const Icon = iconForFile(selectedFile.name, selectedFile.type)
                    return <Icon className="size-4 shrink-0 text-emerald-400" />
                  })()}
                  <span className="truncate font-mono text-[13px] text-zinc-200">{selectedFile.name}</span>
                </div>
                <div className="mt-1 font-mono text-[11px] text-zinc-500">
                  {formatBytes(selectedFile.size)} · {selectedFile.type || 'unknown type'}
                  {selectedFile.size > SINGLE_SHOT_LIMIT && ' · chunked upload (4 MB parts)'}
                </div>
              </div>

              <div className="space-y-1.5">
                <Label htmlFor="file-label" className="text-[11px] font-medium uppercase tracking-wider text-zinc-500">
                  Label (optional)
                </Label>
                <Input
                  id="file-label"
                  value={label}
                  onChange={(e) => setLabel(e.target.value)}
                  placeholder="e.g. Q3 report"
                  className="h-8 border-zinc-800 bg-[#0c0c0f] font-mono text-[13px] text-zinc-200 placeholder:text-zinc-600 focus:border-emerald-400/40"
                />
              </div>

              <div className="panel-sub flex items-center justify-between p-3">
                <div className="space-y-0.5">
                  <div className="text-[13px] font-medium text-zinc-200">Public file</div>
                  <div className="text-[11px] text-zinc-500">
                    If on, anyone with a minted link can download. If off, only you can mint links from the dashboard.
                  </div>
                </div>
                <Switch checked={isPublic} onCheckedChange={setIsPublic} aria-label="Public file" />
              </div>

              {selectedFile.size > 50 * 1024 * 1024 && (
                <div className="flex items-start gap-2 rounded-md border border-amber-400/30 bg-amber-400/10 p-3 text-[11px] leading-relaxed text-amber-400">
                  <AlertCircle className="mt-0.5 size-3.5 shrink-0" />
                  <span>
                    Files over 50 MB require a self-hosted{' '}
                    <a className="underline" href="https://github.com/tdlib/telegram-bot-api" target="_blank" rel="noreferrer">
                      local Telegram Bot API server
                    </a>{' '}
                    for upload, and over 20 MB for download via <code className="font-mono">getFile</code>. The 2 GB ceiling is enforced app-side either way.
                  </span>
                </div>
              )}

              {/* Live chunked-upload progress — bytes confirmed by the server. */}
              {uploadMutation.isPending && uploadProgress && (
                <div className="space-y-1.5">
                  <div className="flex items-center justify-between font-mono text-[11px] text-zinc-500">
                    <span>
                      {uploadProgress.phase === 'init' && 'Preparing chunked upload…'}
                      {uploadProgress.phase === 'chunks' && 'Uploading chunks…'}
                      {uploadProgress.phase === 'complete' && 'Finalizing on Telegram…'}
                      {uploadProgress.phase === 'single' && 'Uploading…'}
                    </span>
                    <span className="tabular">
                      {formatBytes(uploadProgress.sent)} / {formatBytes(uploadProgress.total)} ·{' '}
                      {uploadProgress.total > 0
                        ? Math.min(100, Math.round((uploadProgress.sent / uploadProgress.total) * 100))
                        : 0}
                      %
                    </span>
                  </div>
                  <div className="h-1.5 overflow-hidden rounded-full bg-zinc-800">
                    <div
                      className="h-full rounded-full bg-emerald-500 transition-all duration-200"
                      style={{
                        width: `${uploadProgress.total > 0 ? Math.min(100, (uploadProgress.sent / uploadProgress.total) * 100) : 0}%`,
                      }}
                    />
                  </div>
                  <p className="text-[10px] text-zinc-600">
                    Large files are sent in 4 MB chunks with automatic retries — the upload resumes itself if the connection drops.
                  </p>
                </div>
              )}
            </div>
          )}
          <DialogFooter>
            {uploadMutation.isPending ? (
              <Button
                variant="outline"
                size="sm"
                onClick={cancelUpload}
                className="border-zinc-800 bg-transparent text-zinc-300 hover:bg-zinc-800/40"
              >
                <AlertCircle className="size-3.5" /> Cancel upload
              </Button>
            ) : (
              <Button
                onClick={() => selectedFile && uploadMutation.mutate({ file: selectedFile, label, isPublic })}
                disabled={!selectedFile}
                className="bg-emerald-500 text-emerald-950 hover:bg-emerald-400"
              >
                <Upload className="size-3.5" /> Upload
              </Button>
            )}
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* ── Preview dialog ── */}
      <FilePreviewDialog file={previewTarget} onOpenChange={(v) => !v && setPreviewTarget(null)} />

      {/* ── Get-link dialog (Telegram direct URL + countdown + revoke) ── */}
      <Dialog open={!!linkTarget} onOpenChange={(o) => { if (!o) closeLinkDialog() }}>
        <DialogContent className="border-zinc-800 bg-[#101013] sm:max-w-lg">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2 text-zinc-100">
              <Download className="size-4 text-emerald-400" /> Download link
            </DialogTitle>
            <DialogDescription className="text-zinc-500">
              Fetched straight from Telegram&apos;s <code className="font-mono">getFile</code> API. Telegram revokes the URL after ~1 hour — tap Refresh or Get link again after that.
            </DialogDescription>
          </DialogHeader>

          {linkTarget && (
            <div className="space-y-4">
              {/* File summary */}
              <div className="panel-sub p-3">
                <div className="flex items-center gap-2">
                  {(() => {
                    const Icon = iconForFile(linkTarget.fileName, linkTarget.mimeType)
                    return <Icon className="size-4 shrink-0 text-emerald-400" />
                  })()}
                  <span className="truncate font-mono text-[13px] text-zinc-200">{linkTarget.fileName}</span>
                  {linkTarget.isPublic ? (
                    <Unlock className="size-3 shrink-0 text-zinc-600" />
                  ) : (
                    <Lock className="size-3 shrink-0 text-zinc-600" />
                  )}
                </div>
                <div className="mt-1 font-mono text-[11px] text-zinc-500">
                  {formatBytes(linkTarget.size)} · {linkTarget.mimeType || 'unknown'} · {linkTarget.storageMode} bot
                  {linkTarget.linkRevokedAt && (
                    <span className="text-amber-400"> · link revoked {new Date(linkTarget.linkRevokedAt).toLocaleTimeString()}</span>
                  )}
                </div>
              </div>

              {/* State machine: loading / ready / revoking / revoked / error */}
              {linkState.status === 'loading' && (
                <div className="panel-sub flex items-center gap-2 p-4 text-[13px] text-zinc-500">
                  <Loader2 className="size-4 animate-spin text-emerald-400" />
                  Asking Telegram for a fresh download URL…
                </div>
              )}

              {linkState.status === 'revoking' && (
                <div className="flex items-center gap-2 rounded-md border border-amber-400/30 bg-amber-400/10 p-4 text-[13px] text-amber-400">
                  <Loader2 className="size-4 animate-spin" />
                  Revoking the cached link…
                </div>
              )}

              {linkState.status === 'revoked' && (
                <div className="space-y-3">
                  <div className="flex items-start gap-2 rounded-md border border-amber-400/30 bg-amber-400/10 p-3 text-[11px] leading-relaxed text-amber-400">
                    <AlertCircle className="mt-0.5 size-3.5 shrink-0" />
                    <div className="space-y-1">
                      <p>The cached Telegram URL has been dropped from our server.</p>
                      <p className="text-amber-400/70">
                        Note: Telegram&apos;s own URL remains valid until its natural ~1-hour expiry — we can&apos;t force Telegram to revoke it sooner. But we no longer cache or re-serve it.
                      </p>
                    </div>
                  </div>
                  <Button
                    className="w-full bg-emerald-500 text-emerald-950 hover:bg-emerald-400"
                    size="sm"
                    onClick={() => linkTarget && fetchLink(linkTarget, true)}
                  >
                    <Download className="mr-1.5 size-3.5" /> Get a new link from Telegram
                  </Button>
                </div>
              )}

              {linkState.status === 'error' && (
                <div className="flex items-start gap-2 rounded-md border border-red-400/30 bg-red-500/10 p-3 text-[11px] leading-relaxed text-red-400">
                  <AlertCircle className="mt-0.5 size-3.5 shrink-0" />
                  <div className="space-y-2">
                    <p>{linkState.message}</p>
                    <Button
                      size="sm"
                      variant="outline"
                      onClick={() => linkTarget && fetchLink(linkTarget, true)}
                      className="h-7 border-zinc-800 bg-transparent text-[11px] text-zinc-300 hover:bg-zinc-800/40"
                    >
                      <RefreshCw className="mr-1 size-3" /> Try again (force refresh)
                    </Button>
                  </div>
                </div>
              )}

              {linkState.status === 'ready' && (
                <div className="space-y-3">
                  {/* The Telegram direct URL — read-only, with copy. */}
                  <div className="space-y-1.5">
                    <Label className="flex items-center gap-1.5 text-[11px] font-medium uppercase tracking-wider text-zinc-500">
                      Telegram cloud URL <span className="font-mono text-[9px] normal-case text-zinc-600">expires ~1h</span>
                    </Label>
                    <div className="flex gap-2">
                      <Input
                        readOnly
                        value={linkState.url}
                        className="h-8 border-zinc-800 bg-[#0c0c0f] font-mono text-[11px] text-zinc-300 focus:border-emerald-400/40"
                        onFocus={(e) => e.currentTarget.select()}
                      />
                      <Button
                        size="sm"
                        variant="outline"
                        onClick={() => void copyText(linkState.url, 'Download link copied — valid for ~1 hour')}
                        className="h-8 shrink-0 border-zinc-800 bg-transparent text-zinc-300 hover:bg-zinc-800/40"
                        title="Copy Telegram link"
                      >
                        <Copy className="size-3.5" />
                      </Button>
                    </div>
                  </div>

                  {/* The permanent proxy URL on our origin. */}
                  <div className="space-y-1.5">
                    <Label className="flex items-center gap-1.5 text-[11px] font-medium uppercase tracking-wider text-zinc-500">
                      Permanent proxy URL <span className="font-mono text-[9px] normal-case text-zinc-600">/f/&lt;fileId&gt;</span>
                    </Label>
                    <div className="flex gap-2">
                      <Input
                        readOnly
                        value={linkState.proxyUrl}
                        className="h-8 border-zinc-800 bg-[#0c0c0f] font-mono text-[11px] text-zinc-300 focus:border-emerald-400/40"
                        onFocus={(e) => e.currentTarget.select()}
                      />
                      <Button
                        size="sm"
                        variant="outline"
                        onClick={() => void copyText(linkState.proxyUrl, 'Proxy URL copied')}
                        className="h-8 shrink-0 border-zinc-800 bg-transparent text-zinc-300 hover:bg-zinc-800/40"
                        title="Copy permanent proxy URL"
                      >
                        <Copy className="size-3.5" />
                      </Button>
                    </div>
                  </div>

                  {/* Countdown + expiry notice */}
                  <div
                    className={cn(
                      'flex items-center gap-2 rounded-md border p-2.5 text-[11px]',
                      secondsLeft > 0
                        ? 'border-emerald-400/25 bg-emerald-400/10 text-zinc-300'
                        : 'border-red-400/30 bg-red-500/10 text-red-400',
                    )}
                  >
                    {secondsLeft > 0 ? (
                      <>
                        <Timer className="size-3.5 text-emerald-400" />
                        <span>
                          Valid for <strong className="tabular text-emerald-400">{formatCountdown(secondsLeft)}</strong>
                        </span>
                        <span className="text-zinc-600">· then tap Refresh for a new one</span>
                      </>
                    ) : (
                      <>
                        <Timer className="size-3.5" />
                        <span>This link has expired. Tap Refresh to pull a new one from Telegram.</span>
                      </>
                    )}
                  </div>

                  {/* Action row: Download · Refresh · Revoke */}
                  <div className="flex flex-wrap gap-2">
                    <a href={linkState.url} target="_blank" rel="noreferrer" className="flex-1 min-w-[120px]">
                      <Button className="w-full bg-emerald-500 text-emerald-950 hover:bg-emerald-400" size="sm">
                        <Download className="mr-1.5 size-3.5" /> Download
                      </Button>
                    </a>
                    <Button
                      variant="outline"
                      size="sm"
                      onClick={() => linkTarget && fetchLink(linkTarget, true)}
                      className="h-8 border-zinc-800 bg-transparent text-zinc-300 hover:bg-zinc-800/40"
                      title="Bust the cache and pull a brand-new URL from Telegram"
                    >
                      <RefreshCw className="mr-1.5 size-3.5" /> Refresh
                    </Button>
                    <Button
                      variant="outline"
                      size="sm"
                      onClick={() => linkTarget && revokeLink(linkTarget)}
                      className="h-8 border-red-400/30 bg-transparent text-red-400 hover:bg-red-500/10"
                      title="Drop the cached URL from our server. Telegram's own URL remains valid until its natural ~1h expiry."
                    >
                      <Trash2 className="mr-1.5 size-3.5" /> Revoke
                    </Button>
                  </div>

                  <p className="text-[10px] leading-relaxed text-zinc-600">
                    This is Telegram&apos;s raw cloud link (<code className="font-mono">api.telegram.org/file/…</code>), fetched on
                    demand and cached ~55 min so we don&apos;t spam Telegram. The proxy URL is permanent for public files.
                  </p>
                </div>
              )}
            </div>
          )}
          <DialogFooter>
            <Button variant="outline" size="sm" onClick={closeLinkDialog} className="border-zinc-800 bg-transparent text-zinc-300 hover:bg-zinc-800/40">
              Close
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* ── Delete confirm ── */}
      <AlertDialog open={!!deleteTarget} onOpenChange={(o) => { if (!o) setDeleteTarget(null) }}>
        <AlertDialogContent className="border-zinc-800 bg-[#101013]">
          <AlertDialogHeader>
            <AlertDialogTitle className="text-zinc-100">Delete this file?</AlertDialogTitle>
            <AlertDialogDescription className="text-zinc-500">
              <code className="font-mono text-zinc-300">{deleteTarget?.fileName}</code> will be permanently removed from Telegram
              and any download links will stop working. This cannot be undone.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={deleting} className="border-zinc-800 bg-transparent text-zinc-300 hover:bg-zinc-800/40">
              Cancel
            </AlertDialogCancel>
            <AlertDialogAction
              onClick={() => void confirmDelete()}
              disabled={deleting}
              className="bg-red-500 text-white hover:bg-red-600"
            >
              {deleting ? <Loader2 className="size-4 animate-spin" /> : null}
              Delete
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  )
}

const SINGLE_SHOT_LIMIT = 8 * 1024 * 1024 // mirrors upload-client.ts

/* ── Sortable file-table header ── */
function FileTh({
  label,
  field,
  sortField,
  sortDir,
  onToggleSort,
  className,
}: {
  label: string
  field: SortField
  sortField: SortField
  sortDir: SortDir
  onToggleSort: (f: SortField) => void
  className?: string
}) {
  const active = sortField === field
  return (
    <th className={cn('h-9 cursor-pointer select-none px-3 text-left align-middle', className)}>
      <button
        onClick={() => onToggleSort(field)}
        className="inline-flex items-center gap-1 text-[11px] font-medium uppercase tracking-wider transition-colors hover:text-zinc-300"
        aria-label={`Sort by ${label}`}
      >
        <span className={active ? 'text-zinc-300' : 'text-zinc-500'}>{label}</span>
        <span className={cn('text-[9px] leading-none', active ? 'text-emerald-400' : 'text-zinc-600')} aria-hidden="true">
          {active ? (sortDir === 'asc' ? '▲' : '▼') : '↕'}
        </span>
      </button>
    </th>
  )
}

/* ── Sort dropdown for the table toolbar ── */
function DropdownSort({
  sortField,
  sortDir,
  onSort,
}: {
  sortField: SortField
  sortDir: SortDir
  onSort: (f: SortField, d: SortDir) => void
}) {
  const label = `${sortField} · ${sortDir}`
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <button className="inline-flex h-7 items-center gap-1.5 rounded-md border border-zinc-800 bg-[#0c0c0f] px-2.5 font-mono text-[11px] text-zinc-400 transition-colors hover:border-zinc-700 hover:text-zinc-200 focus-ring">
          {label}
          <ChevronDownIcon />
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-40 border-zinc-800 bg-[#101013]">
        <DropdownMenuLabel className="text-[10px] uppercase tracking-wider text-zinc-500">Sort</DropdownMenuLabel>
        {(['name', 'size', 'date'] as SortField[]).map((f) => (
          <DropdownMenuItem
            key={f}
            onSelect={() => onSort(f, f === 'name' ? 'asc' : 'desc')}
            className={cn('font-mono text-[12px]', sortField === f ? 'text-emerald-400' : 'text-zinc-300', 'focus:bg-zinc-800/60 focus:text-zinc-50')}
          >
            {f} {sortField === f && <span className="ml-auto text-[9px] uppercase">{sortDir}</span>}
          </DropdownMenuItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

function ChevronDownIcon() {
  return (
    <svg viewBox="0 0 24 24" fill="none" className="size-3" aria-hidden="true">
      <path d="m6 9 6 6 6-6" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  )
}

/* ── Row kebab menu: Get link · Preview · Copy id · Revoke · Delete ── */
function FileRowActions({
  file,
  onPreview,
  onGetLink,
  onDelete,
}: {
  file: FileView
  onPreview: () => void
  onGetLink: () => void
  onDelete: () => void
}) {
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <button
          className="grid size-7 place-items-center rounded-md text-zinc-500 opacity-60 transition-colors hover:bg-zinc-800/60 hover:text-zinc-200 group-hover:opacity-100"
          aria-label={`Row actions for ${file.fileName}`}
        >
          <MoreHorizontal className="size-4" />
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-48 border-zinc-800 bg-[#101013]">
        <DropdownMenuItem onSelect={onGetLink} className="text-zinc-300 focus:bg-zinc-800/60 focus:text-zinc-50">
          <Download className="size-4" /> Get link
        </DropdownMenuItem>
        <DropdownMenuItem onSelect={onPreview} className="text-zinc-300 focus:bg-zinc-800/60 focus:text-zinc-50">
          <Eye className="size-4" /> Preview
        </DropdownMenuItem>
        <DropdownMenuItem
          onSelect={() => void copyText(file.fileId, 'File ID copied')}
          className="text-zinc-300 focus:bg-zinc-800/60 focus:text-zinc-50"
        >
          <Copy className="size-4" /> Copy file id
        </DropdownMenuItem>
        <DropdownMenuSeparator className="bg-zinc-800" />
        <DropdownMenuItem
          onSelect={onDelete}
          className="text-red-400 focus:bg-red-500/10 focus:text-red-300"
        >
          <Trash2 className="size-4" /> Delete
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

/* ═══════════════════════════════════════════════════════════════════════════
   Preview dialog — renders by MIME family via /f/<fileId>?inline=1:
   images → <img>, PDF → <object>, text/json → fetched + <pre>, audio/video →
   native elements, everything else → honest "no preview — download".
   ═══════════════════════════════════════════════════════════════════════════ */

function FilePreviewDialog({ file, onOpenChange }: { file: FileView | null; onOpenChange: (v: boolean) => void }) {
  return (
    <Dialog open={!!file} onOpenChange={onOpenChange}>
      <DialogContent className="max-h-[85vh] border-zinc-800 bg-[#101013] sm:max-w-2xl">
        {/* Keyed by file id so preview state resets naturally per file. */}
        {file && <FilePreviewBody key={file.id} file={file} />}
      </DialogContent>
    </Dialog>
  )
}

function FilePreviewBody({ file }: { file: FileView }) {
  const [text, setText] = useState<string | null>(null)
  const [textError, setTextError] = useState<string | null>(null)

  const isImage = file.mimeType.startsWith('image/') || /\.(png|jpe?g|gif|webp|svg|bmp|ico)$/i.test(file.fileName)
  const isPdf = file.mimeType === 'application/pdf' || /\.pdf$/i.test(file.fileName)
  const isTextual =
    file.mimeType.startsWith('text/') ||
    file.mimeType === 'application/json' ||
    /\.(txt|md|json|xml|yaml|yml|csv|log|ini|env|ts|js|jsx|tsx|py|rb|go|rs|sh|css|html)$/i.test(file.fileName)
  const isAudio = file.mimeType.startsWith('audio/') || /\.(mp3|wav|flac|ogg|m4a|aac)$/i.test(file.fileName)
  const isVideo = file.mimeType.startsWith('video/') || /\.(mp4|mov|webm|mkv|avi)$/i.test(file.fileName)

  // Text preview: fetch the inline URL and dump into a mono <pre>. State is
  // only set from async callbacks (the component is keyed per file, so a
  // new file remounts it — no reset effect needed).
  useEffect(() => {
    if (!isTextual) return
    let cancelled = false
    fetch(`/f/${encodeURIComponent(file.fileId)}?inline=1`)
      .then((r) => {
        if (!r.ok) throw new Error(`HTTP ${r.status}`)
        return r.text()
      })
      .then((t) => {
        if (!cancelled) setText(t.length > 100_000 ? t.slice(0, 100_000) + '\n… truncated (100 KB preview limit)' : t)
      })
      .catch((e: unknown) => {
        if (!cancelled) setTextError(e instanceof Error ? e.message : 'Preview failed')
      })
    return () => {
      cancelled = true
    }
  }, [file, isTextual])

  const inlineUrl = `/f/${encodeURIComponent(file.fileId)}?inline=1`

  return (
    <>
      <DialogHeader>
        <DialogTitle className="truncate font-mono text-sm text-zinc-100">{file.fileName}</DialogTitle>
        <DialogDescription className="flex flex-wrap items-center gap-2 font-mono text-[11px] text-zinc-500">
          <span>{file.mimeType || 'unknown type'}</span>
          <span>· {formatBytes(file.size)}</span>
          <span>· {file.downloads} downloads</span>
          <span>· {timeAgo(file.createdAt)}</span>
        </DialogDescription>
      </DialogHeader>

      <div className="panel-sub min-h-48 max-h-[55vh] overflow-auto scroll-slim">
        {isImage && (
          <img
            src={inlineUrl}
            alt={file.fileName}
            className="mx-auto max-h-[52vh] w-auto max-w-full object-contain"
          />
        )}
        {isPdf && (
          <object data={inlineUrl} type="application/pdf" className="h-[52vh] w-full">
            <div className="grid h-full place-items-center p-6 text-center text-[12px] text-zinc-500">
              PDF preview unavailable in this browser.
              <a href={inlineUrl} target="_blank" rel="noreferrer" className="mt-1 text-emerald-400 underline">
                Open in a new tab
              </a>
            </div>
          </object>
        )}
        {isAudio && (
          <div className="p-4">
            <audio controls src={inlineUrl} className="w-full" preload="metadata" />
          </div>
        )}
        {isVideo && (
          <div className="p-2">
            <video controls src={inlineUrl} className="max-h-[52vh] w-full" preload="metadata" />
          </div>
        )}
        {isTextual && (
          <>
            {textError ? (
              <div className="grid place-items-center p-6 text-center font-mono text-[12px] text-red-400">
                {textError}
              </div>
            ) : text === null ? (
              <div className="grid place-items-center py-10">
                <Loader2 className="size-4 animate-spin text-zinc-500" />
              </div>
            ) : (
              <pre className="whitespace-pre-wrap break-all p-3 font-mono text-[11px] leading-relaxed text-zinc-300">
                {text}
              </pre>
            )}
          </>
        )}
        {!isImage && !isPdf && !isTextual && !isAudio && !isVideo && (
          <div className="grid place-items-center gap-2 p-10 text-center">
            <FileGeneric className="size-6 text-zinc-600" />
            <p className="text-[12px] text-zinc-500">No inline preview for this file type.</p>
            <a
              href={`/f/${encodeURIComponent(file.fileId)}`}
              target="_blank"
              rel="noreferrer"
              className="text-[12px] text-emerald-400 underline"
            >
              Download instead
            </a>
          </div>
        )}
      </div>

      <DialogFooter>
        <Button
          variant="outline"
          size="sm"
          onClick={() => void copyText(`/f/${file.fileId}`, 'Proxy URL copied')}
          className="border-zinc-800 bg-transparent text-zinc-300 hover:bg-zinc-800/40"
        >
          <Copy className="size-3.5" /> Copy proxy URL
        </Button>
        <a href={inlineUrl} target="_blank" rel="noreferrer">
          <Button size="sm" className="bg-emerald-500 text-emerald-950 hover:bg-emerald-400">
            <Download className="size-3.5" /> Download
          </Button>
        </a>
      </DialogFooter>
    </>
  )
}
