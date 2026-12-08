import { NextRequest } from 'next/server'
import { authenticateAdmin, ok, fail } from '@/lib/auth'
import {
  adminListAccountManifests,
  isV4ModeActive,
  adminListAllUsers,
  migrateV3ToV4,
  getAccountIndex,
} from '@/lib/data-store'
import { isV6Entry, isV7Entry, isV8Entry, SYSTEM_ACCOUNT_ID } from '@/lib/telegram'
import { v7ChatStats } from '@/lib/v7/chat'
import { v8SyncStats } from '@/lib/v8/sync'

export const runtime = 'nodejs'

/**
 * GET /api/admin/manifests
 * Auth: Bearer onyxbase_...
 *
 * Reports the per-account V4 manifest status: which accounts have manifests
 * pinned in Telegram, their message_id, byte size, record count, and last
 * sync time. Also reports whether the store is in V4 mode (index pinned) or
 * still on the legacy V3 full-state document.
 *
 * This is the data behind the admin panel's "Storage / Manifests" view.
 */
export async function GET(req: NextRequest) {
  const user = await authenticateAdmin(req.headers.get('authorization'))
  if (!user) return fail('Unauthorized. Admin key required.', 401)

  // Explicitly ensure the V4 index has been probed (the cold-boot probe is
  // fire-and-forget and may not have completed yet on a fresh boot).
  await getAccountIndex().catch(() => null)
  const entries = await adminListAccountManifests()
  const v4 = isV4ModeActive()
  const idx = await getAccountIndex().catch(() => null)
  const v6Accounts = (entries ?? []).filter((e) => isV6Entry(e)).length
  const v7Accounts = (entries ?? []).filter((e) => isV7Entry(e)).length
  const v8Accounts = (entries ?? []).filter((e) => isV8Entry(e)).length
  // Build a per-user view that joins the account index entry with the user
  // record (for name/email display).
  const users = adminListAllUsers()
  const userByUserId = new Map(users.map((u) => [u.userId, u]))
  const accounts = (entries ?? []).map((e) => {
    const u = userByUserId.get(e.userId)
    const v6 = isV6Entry(e)
    const v7 = isV7Entry(e)
    const v8 = isV8Entry(e)
    return {
      userId: e.userId,
      isSystem: e.userId === SYSTEM_ACCOUNT_ID,
      name: u?.name ?? (e.userId === SYSTEM_ACCOUNT_ID ? 'System (admin keys)' : null),
      email: u?.email ?? null,
      format: v8 ? 8 : v7 ? 7 : v6 ? 6 : 4,
      messageId: e.messageId,
      bytes: e.bytes,
      recordCount: e.recordCount,
      updatedAt: e.updatedAt,
      // V8 'Fusion' detail (collection text files + shards).
      ...(v8
        ? {
            collectionCount: (e as { fusion?: { collectionCount?: number } }).fusion?.collectionCount ?? 0,
            shardCount: (e as { fusion?: { shardCount?: number } }).fusion?.shardCount ?? 0,
          }
        : {}),
      // V7 'Ignis' detail (LSM segments + sync-doc ops).
      ...(v7
        ? {
            lsmSegments: (e as { lsm?: { segments?: number } }).lsm?.segments ?? 0,
            walOps: (e as { lsm?: { walOps?: number } }).lsm?.walOps ?? 0,
          }
        : {}),
      // legacy V6 detail (absent on legacy V4 entries).
      ...(v6
        ? {
            baseRev: (e as { base?: { rev?: number } }).base?.rev ?? null,
            chunkCount: (e as { base?: { chunks?: unknown[] } }).base?.chunks?.length ?? 0,
            deltaOps: (e as { delta?: { ops?: number } }).delta?.ops ?? 0,
            deltaBytes: (e as { delta?: { bytes?: number } }).delta?.bytes ?? 0,
          }
        : {}),
    }
  })
  return ok({
    v4Mode: v4,
    v6Mode: v6Accounts > 0,
    v7Mode: v7Accounts > 0,
    v8Mode: v8Accounts > 0,
    indexVersion: idx?.version ?? null,
    storageMode: v8Accounts > 0 ? 'v8-fusion' : v7Accounts > 0 ? 'v7-ignis-lsm' : v6Accounts > 0 ? 'legacy-v6-chat' : v4 ? 'v4-per-account' : 'v3-full-state',
    lsm: v7ChatStats(),
    fusion: v8SyncStats(),
    totalAccounts: accounts.length,
    totalBytes: accounts.reduce((s, a) => s + a.bytes, 0),
    accounts,
  })
}

/**
 * POST /api/admin/manifests
 * Auth: Bearer onyxbase_...
 *
 * Manually trigger the V3→V4 migration (splits the legacy full-state document
 * into per-account manifests + pins the V4 index). Idempotent — a no-op if
 * already in V4 mode. Used by the admin panel's "Migrate to per-account
 * storage" button.
 */
export async function POST(req: NextRequest) {
  const user = await authenticateAdmin(req.headers.get('authorization'))
  if (!user) return fail('Unauthorized. Admin key required.', 401)
  const result = await migrateV3ToV4()
  return ok({ result })
}
