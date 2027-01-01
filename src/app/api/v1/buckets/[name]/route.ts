import { withAccount } from '@/lib/account'
import { NextRequest } from 'next/server'
import { authenticateOrRespond, authorize, authorizeFailResponse, ok, fail } from '@/lib/auth'
import { getBucket, updateBucketAccess, deleteBucket } from '@/lib/buckets'
import { listFileRecords } from '@/lib/data-store'

export const runtime = 'nodejs'

type RouteContext = { params: Promise<{ name: string }> }

/**
 * GET /api/v1/buckets/:name — bucket detail + its files.
 */
async function GET_handler(req: NextRequest, ctx: RouteContext) {
  const auth = await authenticateOrRespond(req.headers.get('authorization'))
  if ('errorResponse' in auth) return auth.errorResponse
  const user = auth.user
  const { name } = await ctx.params

  const z = authorize(user, req, { scope: 'read' })
  if (!z.ok) return authorizeFailResponse(z)

  const bucket = await getBucket(user, name)
  if (!bucket) return fail(`Bucket "${name}" does not exist.`, 404)

  const files = listFileRecords(user.dbUserId).filter((f) => (f.bucket ?? null) === bucket.name)
  return ok({
    bucket,
    files: files.map((f) => ({
      id: f.fileId,
      fileName: f.fileName,
      size: f.size,
      isPublic: f.isPublic,
      bucket: f.bucket ?? null,
      createdAt: f.createdAt,
    })),
    fileCount: files.length,
  })
}

/**
 * PATCH /api/v1/buckets/:name — update the access policy.
 * Body: { "access": "public" | "private" }
 */
async function PATCH_handler(req: NextRequest, ctx: RouteContext) {
  const auth = await authenticateOrRespond(req.headers.get('authorization'))
  if ('errorResponse' in auth) return auth.errorResponse
  const user = auth.user
  const { name } = await ctx.params

  let body: Record<string, unknown>
  try {
    body = (await req.json()) as Record<string, unknown>
  } catch {
    return fail('Expected a JSON body: { access }.', 400)
  }

  const z = authorize(user, req, { scope: 'write' })
  if (!z.ok) return authorizeFailResponse(z)

  const access = body.access === 'private' ? 'private' : 'public'
  const res = await updateBucketAccess(user, name, access)
  if (!res.ok) return fail(res.error, 404)
  return ok({ bucket: { name, access }, durable: res.durable })
}

/**
 * DELETE /api/v1/buckets/:name — drop the bucket (files keep existing and
 * fall back to their own per-file access rule).
 */
async function DELETE_handler(req: NextRequest, ctx: RouteContext) {
  const auth = await authenticateOrRespond(req.headers.get('authorization'))
  if ('errorResponse' in auth) return auth.errorResponse
  const user = auth.user
  const { name } = await ctx.params

  const z = authorize(user, req, { scope: 'delete' })
  if (!z.ok) return authorizeFailResponse(z)

  const res = await deleteBucket(user, name)
  if (!res.ok) return fail(res.error, 404)
  return ok({ deleted: true, bucket: name, durable: res.durable })
}

export const GET = withAccount(GET_handler)
export const PATCH = withAccount(PATCH_handler)
export const DELETE = withAccount(DELETE_handler)
