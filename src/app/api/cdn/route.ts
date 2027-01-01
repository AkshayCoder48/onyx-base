import { withAccount } from '@/lib/account'
import { NextRequest } from 'next/server'
import { uok, resolveCredential } from '@/lib/unified-api'

export const runtime = 'nodejs'
export const maxDuration = 60

/**
 * GET /api/cdn — list deliverable files with publicUrl + content-type
 * (PRD CDN metadata surface). Per-file URL minting lives in the catch-all
 * child ([...segments]): /api/cdn/{fileId}, /signed, /stats.
 */

async function GET_handler(req: NextRequest) {
  const cred = await resolveCredential(req, 'read')
  if (!cred.ok) return cred.res
  const { listFileRecords } = await import('@/lib/data-store')
  const origin = new URL(req.url).origin
  const files = listFileRecords(cred.cred.user.dbUserId)
  return uok({
    files: files.map((f) => ({
      id: f.id,
      fileId: f.fileId,
      fileName: f.fileName,
      mimeType: f.mimeType,
      size: f.size,
      bucket: f.bucket ?? null,
      isPublic: f.isPublic,
      downloads: f.downloads,
      publicUrl: f.isPublic ? `${origin}/f/${f.fileId}` : null,
      contentType: f.mimeType,
    })),
    count: files.length,
    totalBytes: files.reduce((a, f) => a + f.size, 0),
  })
}

export const GET = withAccount(GET_handler)
