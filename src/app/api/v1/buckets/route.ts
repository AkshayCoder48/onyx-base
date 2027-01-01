import { withAccount } from '@/lib/account'
import { NextRequest } from 'next/server'
import { authenticateOrRespond, authorize, authorizeFailResponse, ok, fail } from '@/lib/auth'
import { listBuckets, createBucket, validateBucketName, type BucketAccess } from '@/lib/buckets'

export const runtime = 'nodejs'

/**
 * GET /api/v1/buckets — list the account's storage buckets.
 */
async function GET_handler(req: NextRequest) {
  const auth = await authenticateOrRespond(req.headers.get('authorization'))
  if ('errorResponse' in auth) return auth.errorResponse
  const user = auth.user

  const z = authorize(user, req, { scope: 'read' })
  if (!z.ok) return authorizeFailResponse(z)

  const buckets = await listBuckets(user)
  return ok({ buckets, count: buckets.length })
}

/**
 * POST /api/v1/buckets — create (or update) a bucket.
 * Body: { "name": "avatars", "access": "public" | "private" }
 */
async function POST_handler(req: NextRequest) {
  const auth = await authenticateOrRespond(req.headers.get('authorization'))
  if ('errorResponse' in auth) return auth.errorResponse
  const user = auth.user

  let body: Record<string, unknown>
  try {
    body = (await req.json()) as Record<string, unknown>
  } catch {
    return fail('Expected a JSON body: { name, access? }.', 400)
  }

  const nameCheck = validateBucketName(body.name)
  if (!nameCheck.ok) return fail(nameCheck.error, 400)

  const z = authorize(user, req, { scope: 'write' })
  if (!z.ok) return authorizeFailResponse(z)

  const access: BucketAccess = body.access === 'private' ? 'private' : 'public'
  const res = await createBucket(user, nameCheck.name, access)
  if (!res.ok) return fail(res.error, 400)
  return ok({ bucket: res.bucket, existed: res.existed, durable: res.durable }, { status: res.existed ? 200 : 201 })
}

export const GET = withAccount(GET_handler)
export const POST = withAccount(POST_handler)
