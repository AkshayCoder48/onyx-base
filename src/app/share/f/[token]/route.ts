import { NextRequest } from 'next/server'
import { requestContext } from '@/lib/mtproto/context'
import { withPublicApiHandler } from '@/lib/with-api-handler'
import { checkShareLinkForOwner, recordShareAccess } from '@/lib/fusion/share'
import { isFileExpired } from '@/lib/fusion/tools'
import { findFileById } from '@/lib/data-store'

export const runtime = 'nodejs'
export const maxDuration = 300

/** GET /share/f/[token] — validate the link (mode, expiry, password, limits) and stream the file. */
export const GET = withPublicApiHandler('share.file', async (req: NextRequest) => {
  const token = decodeURIComponent(req.nextUrl.pathname.split('/').pop() ?? '')
  const password = req.nextUrl.searchParams.get('pw') ?? req.headers.get('x-share-password') ?? undefined
  const download = req.nextUrl.searchParams.get('dl') === '1'
  const ip = req.headers.get('x-forwarded-for')?.split(',')[0]?.trim() ?? 'unknown'

  // Resolve the owner: share links are records in the owner's engine; the
  // bearer of the token is not authenticated. We scan every account that
  // this instance has rehydrated — the link record itself carries the owner.
  const { findUserByDbId } = await import('@/lib/data-store')
  const { FUSION_COLLECTIONS, listRecords } = await import('@/lib/fusion/records')

  // The token's sealed capability made the wrapper load the owner's account;
  // only that account is ever searched.
  const account = requestContext.getStore()?.account
  for (const owner of account ? [{ id: account.userId }] : []) {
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
    const { streamFileRecordResponse } = await import('@/lib/file-stream')
    const streamed = await streamFileRecordResponse(file, {
      rangeHeader: req.headers.get('range'),
      inline: !download,
      asAttachment: download,
      cacheControl: 'private, no-store',
    })
    if (!streamed) {
      return Response.json({ ok: false, error: 'Storage is temporarily unreachable.' }, { status: 502 })
    }
    return streamed
  }
  return Response.json({ ok: false, error: 'Link not found.' }, { status: 404 })
})
