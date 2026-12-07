import { withApiHandler } from '@/lib/with-api-handler'

export const runtime = 'nodejs'
export const maxDuration = 120

/**
 * /api/fusion/storage — the Storage-group features (Inbox, Lens, Host,
 * Chronicle, Recycle, Share, Snapshot, Expiry, Alchemy-adjacent ops).
 * Same dispatcher pattern as /api/fusion/tools.
 */
export const POST = withApiHandler({
  operation: 'fusion.storage.dispatch',
  handler: async (req, ctx) => {
    const body = (await req.json().catch(() => ({}))) as Record<string, unknown>
    const feature = String(body.feature ?? '')
    const op = String(body.op ?? '')
    const user = ctx.user as import('@/lib/auth').AuthenticatedUser

    // ── Inbox ──────────────────────────────────────────────────────────────
    if (feature === 'inbox') {
      const { inbox } = await import('@/lib/fusion/files')
      if (op === 'list') {
        const r = inbox(user, {
          source: body.source ? (String(body.source) as 'upload' | 'telegram' | 'fetch' | 'alchemy' | 'compress') : undefined,
          bucket: body.bucket ? String(body.bucket) : undefined,
          q: body.q ? String(body.q) : undefined,
          limit: body.limit !== undefined ? Number(body.limit) : undefined,
          offset: body.offset !== undefined ? Number(body.offset) : undefined,
        })
        return ctx.ok({ ...r })
      }
    }

    // ── Chronicle (file versions) ───────────────────────────────────────────
    if (feature === 'chronicle') {
      const { listFileVersions, restoreFileVersion, deleteFileVersion } = await import('@/lib/fusion/tools')
      if (op === 'list') return ctx.ok({ versions: await listFileVersions(user, String(body.fileId ?? '')) })
      if (op === 'restore') {
        const r = await restoreFileVersion(user, String(body.versionId ?? ''))
        if (!r.ok) return ctx.fail(String(r.error), 400)
        return ctx.ok({ restored: true })
      }
      if (op === 'delete-version') {
        const ok = await deleteFileVersion(user, String(body.versionId ?? ''))
        return ctx.ok({ deleted: ok })
      }
    }

    // ── Share links ─────────────────────────────────────────────────────────
    if (feature === 'share') {
      const share = await import('@/lib/fusion/share')
      if (op === 'create') {
        const targetKind = String(body.targetKind ?? 'file') === 'paste' ? 'paste' : 'file'
        const link = await share.createShareLink(user, {
          target: { kind: targetKind, id: String(body.targetId ?? '') },
          mode: ['public', 'password', 'preview-only', 'download-only'].includes(String(body.mode)) ? (String(body.mode) as 'public' | 'password' | 'preview-only' | 'download-only') : 'public',
          password: body.password ? String(body.password) : null,
          ttlMinutes: body.ttlMinutes !== undefined ? Number(body.ttlMinutes) : null,
          maxDownloads: body.maxDownloads !== undefined ? Number(body.maxDownloads) : null,
        })
        return ctx.ok({ link: share.shareView(link) })
      }
      if (op === 'list') {
        const links = await share.listShareLinks(user, body.targetKind ? (String(body.targetKind) as 'file' | 'paste') : undefined, body.targetId ? String(body.targetId) : undefined)
        return ctx.ok({ links })
      }
      if (op === 'revoke') {
        const ok = await share.revokeShareLink(user, String(body.id ?? ''))
        return ctx.ok({ revoked: ok })
      }
      if (op === 'delete') {
        const ok = await share.deleteShareLink(user, String(body.id ?? ''))
        return ctx.ok({ deleted: ok })
      }
    }

    // ── Host (static asset serving config) ──────────────────────────────────
    if (feature === 'host') {
      const files = await import('@/lib/fusion/files')
      if (op === 'enable') {
        const r = await files.hostFile(user, String(body.fileId ?? ''), {
          path: body.path ? String(body.path) : undefined,
          cacheControl: body.cacheControl ? String(body.cacheControl) : undefined,
          corsOrigin: body.corsOrigin ? String(body.corsOrigin) : undefined,
        })
        if ('error' in r) return ctx.fail(String(r.error), 400)
        return ctx.ok({ config: r })
      }
      if (op === 'disable') return ctx.ok({ disabled: await files.unhostFile(user, String(body.fileId ?? '')) })
      if (op === 'list') return ctx.ok({ hosted: await files.listHosted(user) })
    }

    // ── Recycle ────────────────────────────────────────────────────────────
    if (feature === 'recycle') {
      const recycle = await import('@/lib/fusion/recycle')
      if (op === 'file') {
        const r = await recycle.recycleFile(user, String(body.fileId ?? ''))
        if (!r.ok) return ctx.fail(String(r.error), 404)
        return ctx.ok({ recycled: true })
      }
      if (op === 'key') {
        const r = await recycle.recycleKey(user, String(body.collection ?? ''), String(body.key ?? ''))
        if (!r.ok) return ctx.fail(String(r.error), 404)
        return ctx.ok({ recycled: true })
      }
      if (op === 'list') {
        const items = await recycle.listRecycle(user, {
          kind: body.kind === 'file' || body.kind === 'key' ? body.kind : undefined,
          q: body.q ? String(body.q) : undefined,
        })
        return ctx.ok({ items })
      }
      if (op === 'restore') {
        const r = await recycle.restoreRecycleItem(user, String(body.id ?? ''))
        if (!r.ok) return ctx.fail(String(r.error), 400)
        return ctx.ok({ restored: r.restored })
      }
      if (op === 'purge') {
        const r = await recycle.purgeRecycleItem(user, String(body.id ?? ''))
        if (!r.ok) return ctx.fail(String(r.error), 400)
        return ctx.ok({ purged: true })
      }
      if (op === 'sweep') return ctx.ok({ purged: await recycle.sweepRecycle(user) })
    }

    // ── Expiry ──────────────────────────────────────────────────────────────
    if (feature === 'expiry') {
      const { setFileExpiry, listExpiringItems, expiryHistory } = await import('@/lib/fusion/tools')
      if (op === 'set') {
        const r = await setFileExpiry(user, String(body.fileId ?? ''), body.ttlMinutes !== undefined ? Number(body.ttlMinutes) : null)
        if ('error' in r) return ctx.fail(String(r.error), 404)
        return ctx.ok({ ...r })
      }
      if (op === 'list') return ctx.ok({ expiring: await listExpiringItems(user) })
      if (op === 'history') return ctx.ok({ history: await expiryHistory(user) })
    }

    // ── Snapshot ────────────────────────────────────────────────────────────
    if (feature === 'snapshot') {
      const { createSnapshot, listSnapshots, restoreSnapshot, renameSnapshot, deleteSnapshot } = await import('@/lib/fusion/tools')
      if (op === 'create') {
        const snap = await createSnapshot(user, String(body.collection ?? ''), body.note ? String(body.note) : undefined)
        return ctx.ok({ snapshot: { id: snap.id, collection: snap.collection, keyCount: snap.keyCount, bytes: snap.bytes, createdAt: snap.createdAt } })
      }
      if (op === 'list') return ctx.ok({ snapshots: await listSnapshots(user, body.collection ? String(body.collection) : undefined) })
      if (op === 'restore') {
        const r = await restoreSnapshot(user, String(body.id ?? ''))
        if ('error' in r) return ctx.fail(String(r.error), 400)
        return ctx.ok({ ...r })
      }
      if (op === 'rename') return ctx.ok({ renamed: await renameSnapshot(user, String(body.id ?? ''), String(body.note ?? '')) })
      if (op === 'delete') return ctx.ok({ deleted: await deleteSnapshot(user, String(body.id ?? '')) })
    }

    return ctx.fail(`Unknown feature/op: ${feature || '—'}/${op || '—'}`, 400)
  },
})
