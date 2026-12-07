import { withApiHandler } from '@/lib/with-api-handler'

export const runtime = 'nodejs'
export const maxDuration = 120

/**
 * /api/fusion/tools — the Tools-group features (Fetch, Alchemy, Sweep,
 * Scout, Inspector, Compress, Transfer, Clipboard, Paste, Diff, Slice).
 *
 * One POST dispatcher (`feature` + `op` + params) — every feature lives in
 * the same app, same engine, same auth. The dashboard's Fusion panels call
 * this; external integrations use the dedicated /api/recall/* and /api/ai/v1/*
 * surfaces instead.
 */
export const POST = withApiHandler({
  operation: 'fusion.tools.dispatch',
  handler: async (req, ctx) => {
    const body = (await req.json().catch(() => ({}))) as Record<string, unknown>
    const feature = String(body.feature ?? '')
    const op = String(body.op ?? '')
    const user = ctx.user as import('@/lib/auth').AuthenticatedUser

    // ── Fetch ─────────────────────────────────────────────────────────────
    if (feature === 'fetch') {
      const { fetchImport, fetchHistory } = await import('@/lib/fusion/files')
      if (op === 'import') {
        const r = await fetchImport(user, String(body.url ?? ''), {
          bucket: body.bucket ? String(body.bucket) : null,
          label: body.label ? String(body.label) : null,
        })
        if (!r.ok) return ctx.fail(String(r.error), 400)
        return ctx.ok({ file: r.file })
      }
      if (op === 'history') return ctx.ok({ history: await fetchHistory(user) })
    }

    // ── Alchemy ────────────────────────────────────────────────────────────
    if (feature === 'alchemy') {
      const { alchemyTransform } = await import('@/lib/fusion/tools')
      if (op === 'transform') {
        const kind = String(body.kind ?? 'checksum') as 'resize' | 'compress' | 'json-format' | 'text-extract' | 'checksum'
        const r = await alchemyTransform(user, String(body.fileId ?? ''), { kind }, {
          toBucket: body.toBucket ? String(body.toBucket) : null,
        })
        if (!r.ok) return ctx.fail(String(r.error), 400)
        return ctx.ok({ newFileId: r.newFileId, note: r.note })
      }
    }

    // ── Sweep ──────────────────────────────────────────────────────────────
    if (feature === 'sweep') {
      const { sweepDuplicates } = await import('@/lib/fusion/tools')
      if (op === 'scan') {
        const r = await sweepDuplicates(user, { bucket: body.bucket ? String(body.bucket) : undefined })
        return ctx.ok({ ...r, note: 'Duplicate deletion always requires explicit confirmation — nothing is auto-deleted.' })
      }
    }

    // ── Scout ──────────────────────────────────────────────────────────────
    if (feature === 'scout') {
      const { scout, recentSearches } = await import('@/lib/fusion/files')
      if (op === 'search') {
        const kinds = Array.isArray(body.kinds) ? (body.kinds as string[]) : undefined
        const r = await scout(user, {
          q: String(body.q ?? ''),
          kind: kinds as never,
          collection: body.collection ? String(body.collection) : undefined,
          bucket: body.bucket ? String(body.bucket) : undefined,
          since: body.since ? String(body.since) : undefined,
          limit: body.limit !== undefined ? Number(body.limit) : undefined,
          offset: body.offset !== undefined ? Number(body.offset) : undefined,
        })
        return ctx.ok({ ...r })
      }
      if (op === 'recent') return ctx.ok({ recent: await recentSearches(user) })
    }

    // ── Inspector ──────────────────────────────────────────────────────────
    if (feature === 'inspector') {
      const { inspectFile } = await import('@/lib/fusion/tools')
      if (op === 'inspect') {
        const r = await inspectFile(user, String(body.fileId ?? ''), {
          maxBytes: body.maxBytes !== undefined ? Number(body.maxBytes) : undefined,
        })
        if ('error' in r) return ctx.fail(String(r.error), 400)
        return ctx.ok({ ...r })
      }
    }

    // ── Compress ───────────────────────────────────────────────────────────
    if (feature === 'compress') {
      const { compressFiles, extractArchive, listArchive } = await import('@/lib/fusion/files')
      if (op === 'create') {
        const ids = Array.isArray(body.fileIds) ? (body.fileIds as string[]) : []
        const r = await compressFiles(user, ids, {
          toBucket: body.toBucket ? String(body.toBucket) : null,
          name: body.name ? String(body.name) : undefined,
        })
        if (!r.ok) return ctx.fail(String(r.error), 400)
        return ctx.ok({ archive: { fileId: r.fileId, entries: r.entries, bytes: r.bytes } })
      }
      if (op === 'list') {
        const r = await listArchive(user, String(body.fileId ?? ''))
        if ('error' in r) return ctx.fail(String(r.error), 400)
        return ctx.ok({ ...r })
      }
      if (op === 'extract') {
        const r = await extractArchive(user, String(body.fileId ?? ''), {
          toBucket: body.toBucket ? String(body.toBucket) : null,
          select: Array.isArray(body.select) ? (body.select as string[]) : undefined,
        })
        if (!r.ok) return ctx.fail(String(r.error), 400)
        return ctx.ok({ created: r.created, skipped: r.skipped })
      }
    }

    // ── Transfer ────────────────────────────────────────────────────────────
    if (feature === 'transfer') {
      const { transferFiles, listTransfers } = await import('@/lib/fusion/tools')
      if (op === 'run') {
        const ids = Array.isArray(body.fileIds) ? (body.fileIds as string[]) : []
        const r = await transferFiles(user, {
          fileIds: ids,
          toBucket: String(body.toBucket ?? ''),
          op: body.move === false ? 'copy' : 'move',
        })
        if ('error' in r) return ctx.fail(String(r.error), 400)
        return ctx.ok({ job: r })
      }
      if (op === 'history') return ctx.ok({ jobs: await listTransfers(user) })
    }

    // ── Paste ──────────────────────────────────────────────────────────────
    if (feature === 'paste') {
      const paste = await import('@/lib/fusion/paste')
      if (op === 'create') {
        const r = await paste.createPaste(user, {
          title: body.title ? String(body.title) : undefined,
          language: body.language ? String(body.language) : undefined,
          content: String(body.content ?? ''),
          isPublic: body.isPublic !== false,
          ttlMinutes: body.ttlMinutes !== undefined ? Number(body.ttlMinutes) : null,
        })
        if (!r.ok) return ctx.fail(String(r.error), 400)
        return ctx.ok({ paste: { id: r.paste.id, slug: r.paste.slug } })
      }
      if (op === 'list') return ctx.ok({ pastes: await paste.listPastes(user) })
      if (op === 'get') {
        const r = await paste.getPaste(user, String(body.id ?? ''))
        if (!r.ok) return ctx.fail(String(r.error), 404)
        return ctx.ok({ paste: r.paste })
      }
      if (op === 'update') {
        const r = await paste.updatePaste(user, String(body.id ?? ''), {
          title: body.title !== undefined ? String(body.title) : undefined,
          language: body.language !== undefined ? String(body.language) : undefined,
          content: body.content !== undefined ? String(body.content) : undefined,
          isPublic: body.isPublic !== undefined ? Boolean(body.isPublic) : undefined,
          ttlMinutes: body.ttlMinutes !== undefined ? Number(body.ttlMinutes) : undefined,
        })
        if (!r.ok) return ctx.fail(String(r.error), 400)
        return ctx.ok({ paste: paste.makePasteView(r.paste) })
      }
      if (op === 'delete') return ctx.ok({ deleted: await paste.deletePaste(user, String(body.id ?? '')) })
    }

    // ── Diff ───────────────────────────────────────────────────────────────
    if (feature === 'diff') {
      if (op === 'keys') {
        const { diffKeys } = await import('@/lib/fusion/tools')
        const r = await diffKeys(user, String(body.collection ?? ''), String(body.keyA ?? ''), body.keyB ? String(body.keyB) : undefined)
        if ('error' in r) return ctx.fail(String(r.error), 404)
        return ctx.ok({ ...r })
      }
      if (op === 'snapshots') {
        const { compareSnapshots } = await import('@/lib/fusion/tools')
        const r = await compareSnapshots(user, String(body.a ?? ''), String(body.b ?? ''))
        if ('error' in r) return ctx.fail(String(r.error), 404)
        return ctx.ok({ ...r })
      }
    }

    // ── Slice ──────────────────────────────────────────────────────────────
    if (feature === 'slice') {
      const { sliceRead, sliceEdit } = await import('@/lib/fusion/slice')
      if (op === 'read') {
        const r = await sliceRead(user, String(body.collection ?? ''), String(body.key ?? ''), {
          mode: body.mode === 'json' || body.mode === 'text' ? body.mode : 'auto',
          start: body.start !== undefined ? Number(body.start) : undefined,
          end: body.end !== undefined ? Number(body.end) : undefined,
          fromLine: body.fromLine !== undefined ? Number(body.fromLine) : undefined,
          toLine: body.toLine !== undefined ? Number(body.toLine) : undefined,
          page: body.page !== undefined ? Number(body.page) : undefined,
          pageSize: body.pageSize !== undefined ? Number(body.pageSize) : undefined,
          path: body.path ? String(body.path) : undefined,
        })
        if (!r.ok) return ctx.fail(String(r.error), 404)
        return ctx.ok({ read: r.read })
      }
      if (op === 'edit') {
        const kind = String(body.editKind ?? 'json-set')
        const r = await sliceEdit(user, String(body.collection ?? ''), String(body.key ?? ''), {
          kind: kind as never,
          start: body.start !== undefined ? Number(body.start) : 0,
          end: body.end !== undefined ? Number(body.end) : 0,
          replacement: body.replacement !== undefined ? String(body.replacement) : '',
          text: body.text !== undefined ? String(body.text) : '',
          path: body.path ? String(body.path) : '',
          value: body.value,
        } as never, {
          expectedUpdatedAt: body.expectedUpdatedAt ? String(body.expectedUpdatedAt) : undefined,
        })
        if (!r.ok) return ctx.fail(String(r.error), r.status ?? 400)
        return ctx.ok({ updatedAt: r.newUpdatedAt, preview: r.preview, note: r.note })
      }
    }

    // ── Clipboard ──────────────────────────────────────────────────────────
    if (feature === 'clipboard') {
      if (op === 'refs') {
        // Copyable reference formats for every resource type.
        const origin = new URL(req.url).origin
        const fileId = body.fileId ? String(body.fileId) : null
        const collection = body.collection ? String(body.collection) : null
        const key = body.key ? String(body.key) : null
        const pasteId = body.pasteId ? String(body.pasteId) : null
        const out: Record<string, string> = {}
        if (fileId) {
          out.fileLink = `${origin}/f/${fileId}`
          out.fileApi = `curl ${origin}/api/files/${fileId} -H "Authorization: Bearer <key>"`
        }
        if (collection && key) {
          out.keyRef = `${collection}/${key}`
          out.keyApi = `curl "${origin}/api/v1/get?key=${encodeURIComponent(key)}&collection=${encodeURIComponent(collection)}" -H "Authorization: Bearer <key>"`
        }
        if (pasteId) out.pasteLink = `${origin}/share/paste/${pasteId}`
        out.origin = origin
        return ctx.ok({ refs: out })
      }
    }

    return ctx.fail(`Unknown feature/op: ${feature || '—'}/${op || '—'}`, 400)
  },
})
