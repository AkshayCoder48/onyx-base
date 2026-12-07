import { NextRequest } from 'next/server'
import { withPublicApiHandler } from '@/lib/with-api-handler'
import { checkShareLinkForOwner, recordShareAccess } from '@/lib/fusion/share'
import { isFileExpired } from '@/lib/fusion/tools'
import { getCachedFileDownloadUrl } from '@/lib/telegram'
import { resolveFileBotToken, resolveFileBotApiBaseUrl, findFileById } from '@/lib/data-store'

export const runtime = 'nodejs'
export const maxDuration = 300

/**
 * GET /share/f/[token] — the public share-link endpoint.
 *
 * Flow: token → owner account (the only account whose __share_links__
 * contains it — token is 32-char CSPRNG, so a cross-account probe is
 * computationally infeasible) → validate mode/expiry/password/limits →
 * serve the file bytes (streamed from the cached Telegram URL; the storage
 * reference never leaks).
 */
export const GET = withPublicApiHandler('share.file', async (req: NextRequest) => {
  const token = decodeURIComponent(req.nextUrl.pathname.split('/').pop() ?? '')
  const password = req.nextUrl.searchParams.get('pw') ?? req.headers.get('x-share-password') ?? undefined
  const download = req.nextUrl.searchParams.get('dl') === '1'
  const ip = req.headers.get('x-forwarded-for')?.split(',')[0]?.trim() ?? 'unknown'

  // Resolve the owner: share links are records in the owner's engine; the
  // bearer of the token is not authenticated. We scan every account that
  // this instance has rehydrated — the link record itself carries the owner.
  const { allUsersSnapshot, findUserByDbId } = await import('@/lib/data-store')
  const { FUSION_COLLECTIONS, listRecords } = await import('@/lib/fusion/records')

  for (const owner of allUsersSnapshot()) {
    const userRec = findUserByDbId(owner.id)
    if (!userRec) continue
    const auth = { userId: userRec.userId, dbUserId: owner.id, apiKeyId: 'internal', apiKeyName: 'share-resolver', isAdmin: false }
    const rows = await listRecords<{ token: string }>(auth, FUSION_COLLECTIONS.shareLinks).catch(() => [])
    if (!rows.some((r) => r.value?.token === token)) continue

    const check = await checkShareLinkForOwner(auth, token, { password, ip, download })
    if (!check.ok) {
      return Response.json({ ok: false, error: check.error }, { status: check.status })
    }
    const link = check.link
    if (link.target.kind !== 'file') {
      return Response.json({ ok: false, error: 'This link does not point at a file.' }, { status: 400 })
    }
    // Expiry (Fusion-managed) re-check.
    if (await isFileExpired(auth, link.target.id)) {
      return Response.json({ ok: false, error: 'The shared file has expired.' }, { status: 410 })
    }
    const file = findFileById(owner.id, link.target.id)
    if (!file) {
      return Response.json({ ok: false, error: 'The shared file no longer exists.' }, { status: 404 })
    }
    await recordShareAccess(auth, link, { ip, ok: true, download })
    const dl = await getCachedFileDownloadUrl(file.telegramFileId, resolveFileBotToken(file), resolveFileBotApiBaseUrl(file))
    if (!dl) {
      return Response.json({ ok: false, error: 'Storage is temporarily unreachable.' }, { status: 502 })
    }
    const upstream = await fetch(dl.url)
    if (!upstream.ok || !upstream.body) {
      return Response.json({ ok: false, error: 'Storage is temporarily unreachable.' }, { status: 502 })
    }
    const headers = new Headers()
    headers.set('Content-Type', file.mimeType || 'application/octet-stream')
    const safeName = encodeURIComponent(file.fileName).replace(/'/g, '%27')
    headers.set('Content-Disposition', `${download ? 'attachment' : 'inline'}; filename="${safeName}"; filename*=UTF-8''${safeName}`)
    return new Response(upstream.body, { status: 200, headers })
  }
  return Response.json({ ok: false, error: 'Link not found.' }, { status: 404 })
})
