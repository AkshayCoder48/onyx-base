import { NextRequest } from 'next/server'
import { authenticateOrRespond, ok, fail } from '@/lib/auth'
import { v7Ok } from '@/lib/v7'
import {
  listApiKeys,
  createApiKey,
  resolveChatId,
  awaitDurabilityGate,
  type ApiKeyScope,
  type ApiKeyOpts,
} from '@/lib/data-store'
import { logAction, convergeAccountView } from '@/lib/kv'
import { lastThrottleInfo, sendEventMessage } from '@/lib/telegram'

export const runtime = 'nodejs'
// maxDuration 60: the durability gates (20-25s server-side caps over the
// Telegram sync) must be allowed to COMPLETE. With the platform default
// (10-15s) Vercel aborted mid-gate requests (500/FUNCTION_INVOCATION_TIMEOUT),
// the client re-POSTed, and a single SET amplified into a minute-plus of
// retries. 60s is the Hobby-plan ceiling; the gates themselves stay bounded
// at 20-25s so the function normally returns in 2-4s.
export const maxDuration = 60

/** Shape returned to the dashboard (everything except the raw key on reads). */
function apiKeyToView(k: ReturnType<typeof listApiKeys>[number]) {
  return {
    id: k.id,
    name: k.name,
    key: k.key,
    createdAt: k.createdAt,
    lastUsedAt: k.lastUsedAt,
    revoked: k.revoked,
    // Defensively default v3 fields — old keys created before scopes existed
    // (or loaded from a v2 manifest) may have these as undefined.
    scopes: Array.isArray(k.scopes) ? k.scopes : [],
    expiresAt: k.expiresAt ?? null,
    collectionAllowList: Array.isArray(k.collectionAllowList) ? k.collectionAllowList : [],
    tableAllowList: Array.isArray(k.tableAllowList) ? k.tableAllowList : [],
    rateLimitPerMin: k.rateLimitPerMin ?? null,
    rateLimitMbPerDay: k.rateLimitMbPerDay ?? null,
  }
}

/** GET /api/dashboard/api-keys — list the developer's API keys. */
export async function GET(req: NextRequest) {
  const auth = await authenticateOrRespond(req.headers.get('authorization'))
  if ('errorResponse' in auth) return auth.errorResponse
  const user = auth.user

  // Read-your-writes: converge with the durable tip before answering.
  const forceFresh = req.nextUrl.searchParams.get('fresh') === '1'
  await convergeAccountView(user, { forceFresh })
  const keys = listApiKeys(user.dbUserId)
  return v7Ok({ apiKeys: keys.map(apiKeyToView) }, req.headers.get('if-none-match'))
}

/**
 * POST /api/dashboard/api-keys — mint a new API key.
 *
 * Body:
 *   name: string                       (required)
 *   scopes?: ApiKeyScope[]             (empty/omitted = full access)
 *   expiresAt?: string | null          (ISO timestamp, null = never)
 *   collectionAllowList?: string[]     (empty = all)
 *   tableAllowList?: string[]          (empty = all)
 *   rateLimitPerMin?: number | null    (null/0 = unlimited)
 *   rateLimitMbPerDay?: number | null  (null/0 = unlimited)
 */
export async function POST(req: NextRequest) {
  const auth = await authenticateOrRespond(req.headers.get('authorization'))
  if ('errorResponse' in auth) return auth.errorResponse
  const user = auth.user

  const body = await req.json().catch(() => ({}))
  const name = (body.name as string) || 'new-key'

  const opts: ApiKeyOpts = {
    scopes: Array.isArray(body.scopes) ? (body.scopes as ApiKeyScope[]) : undefined,
    expiresAt: body.expiresAt === null ? null : (body.expiresAt as string | undefined),
    collectionAllowList: Array.isArray(body.collectionAllowList) ? body.collectionAllowList : undefined,
    tableAllowList: Array.isArray(body.tableAllowList) ? body.tableAllowList : undefined,
    rateLimitPerMin: body.rateLimitPerMin === null ? null : (body.rateLimitPerMin as number | undefined),
    rateLimitMbPerDay: body.rateLimitMbPerDay === null ? null : (body.rateLimitMbPerDay as number | undefined),
  }

  const created = createApiKey(user.dbUserId, name, opts)
  // DURABILITY GATE (the "key creation broken" fix): the old route returned
  // success in ~300ms while the pin was still a debounced 1s away — a
  // failed/throttled sync silently dropped the "created" key (it vanished
  // on the next refetch from another instance). Await the pinned state
  // (bounded 22s) and report `durable` honestly; false = retryable.
  const durable = await awaitDurabilityGate(user.userId, `apikey.create:${name}`)
  await logAction(user, 'apikey.create', undefined, `name=${name} scopes=${created.scopes.join(',') || '*'}`, 'dashboard')
  void sendEventMessage(
    {
      owner: user.userId,
      event: 'apikey.create',
      detail: `name=${name} scopes=${created.scopes.join(',') || '*'}`,
      source: 'dashboard',
      ts: Math.floor(Date.now() / 1000),
    },
    resolveChatId(user.dbUserId),
  )
  return ok({ apiKey: apiKeyToView(created), durable, ...(durable ? {} : { throttle: lastThrottleInfo() ?? undefined }) })
}
