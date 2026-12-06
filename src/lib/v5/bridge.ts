/**
 * OnyxBase — V5 → V8 'Fusion' bridge (the v5-delta retirement).
 *
 * PROBLEM: the legacy V5 KV engine kept its own Telegram durability channels —
 * every `/api/v5/kv` write fire-and-forget a `v5-delta-<ts>.json.gz` document
 * (caption `ONYXBASE_V5_DELTA|...`) into the storage chat, plus periodic full
 * snapshots + mirror audit messages. After V8 Fusion became THE record engine
 * (website, /v1 APIs and the bot all ride it), the v5 REST surface was the
 * last writer still shipping legacy delta documents.
 *
 * FIX (unified architecture, one engine): every v5 data operation now rides
 * the SAME V8 Fusion engine as every other surface. Each v5 owner maps onto a
 * main-store account:
 *   - v5 owners whose id IS a main public userId (the V4→V5 account migration
 *     deliberately used the main userId as the v5 account id) reuse their REAL
 *     account — their v5 data lands in the same account the dashboard shows;
 *   - every other owner (master / admin / v5-only registrations) gets a
 *     namespaced bridge account `v5_<owner>` with its own V8 engine —
 *     per-account isolation (RLS by construction) is preserved.
 *
 * Existing v5_kv SQLite rows are imported ONCE into the engine on the first
 * bridged operation. The import marker is itself a durable record in the
 * account (`__v5__` collection), so a COLD instance that rehydrates the
 * account sees the marker in its engine and never re-imports (and never
 * clobbers newer V8 data with stale rows).
 *
 * FAILSAFE: if the main data store is unavailable, the bridge returns null and
 * the v5 module falls back to the legacy SQLite path (delta uploads included)
 * — honest degradation, never a hard outage.
 */

import type { AuthenticatedUser } from '@/lib/auth'
import { detectValueType } from '@/lib/auth'
import {
  createUser,
  findUserByPublicId,
  findRecordAsync,
  flushAccountSync,
  maybeRehydrateAccount,
  upsertRecordsBulk,
} from '@/lib/data-store'
import { v5db } from './db'

/** Reserved collection for bridge bookkeeping (system-style name, like __tables__). */
const BRIDGE_COLLECTION = '__v5__'
const BRIDGE_MARKER_KEY = 'bridge_import'

interface BridgeEntry {
  user: AuthenticatedUser
}

const globalForBridge = globalThis as unknown as {
  __onyxV5Bridge?: Map<string, BridgeEntry>
  __onyxV5BridgeInFlight?: Map<string, Promise<BridgeEntry | null>>
  __onyxV5BridgeImported?: Set<string>
}

/** owner → bridge account (survives dev HMR). */
const bridgeCache: Map<string, BridgeEntry> = (globalForBridge.__onyxV5Bridge ??= new Map())
/** owner → single-flight bridge resolution (concurrent first-writes must not double-create). */
const bridgeInFlight: Map<string, Promise<BridgeEntry | null>> =
  (globalForBridge.__onyxV5BridgeInFlight ??= new Map())
/** owners whose SQLite rows were imported (or proven imported) on this instance. */
const importedOwners: Set<string> = (globalForBridge.__onyxV5BridgeImported ??= new Set())

/** Sanitize an owner id into a public userId for the bridge account. */
function bridgeUserIdFor(owner: string): string {
  const safe = owner.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 48)
  return `v5_${safe}`
}

function toAuthedUser(userId: string, dbUserId: string, apiKeyId?: string, apiKeyName?: string): AuthenticatedUser {
  return {
    userId,
    dbUserId,
    apiKeyId: apiKeyId ?? 'v5-bridge',
    apiKeyName: apiKeyName ?? 'v5 bridge',
    isAdmin: false,
  }
}

/**
 * Resolve (and create when needed) the main-store account for a v5 owner.
 * Never throws — returns null only when the main store is unusable, in which
 * case the caller keeps its legacy behavior.
 */
export async function resolveBridgeUser(owner: string): Promise<AuthenticatedUser | null> {
  if (!owner) return null
  const cached = bridgeCache.get(owner)
  if (cached) return cached.user

  const inFlight = bridgeInFlight.get(owner)
  if (inFlight) return (await inFlight)?.user ?? null

  const task = (async (): Promise<BridgeEntry | null> => {
    try {
      const log = (source: string, extra?: Record<string, unknown>) =>
        console.log(
          JSON.stringify({
            t: new Date().toISOString(),
            operation: 'v5.bridge.resolve',
            level: 'info',
            owner,
            source,
            ...extra,
          }),
        )
      // 1. v5 rows created by the V4→V5 migration carry the MAIN public
      //    userId as the v5 account id — those owners reuse their real account.
      if (/^usr_[a-z0-9]{1,32}$/.test(owner)) {
        const existing = findUserByPublicId(owner)
        if (existing) {
          log('reused-main')
          return { user: toAuthedUser(existing.userId, existing.id, 'v5-bridge', 'v5 bridge') }
        }
        // Cold instance: the account may be durably known (pinned V8 entry)
        // but not yet restored into this instance's store — rehydrate before
        // concluding "no such user" (identity-first, exactly like auth).
        await maybeRehydrateAccount(owner).catch(() => false)
        const rehydrated = findUserByPublicId(owner)
        if (rehydrated) {
          log('rehydrated-main')
          return { user: toAuthedUser(rehydrated.userId, rehydrated.id, 'v5-bridge', 'v5 bridge') }
        }
        // A v5-only usr_* registration (never a main user) — falls through
        // to the namespaced bridge account below.
      }

      // 2. Namespaced bridge account for every other owner (master / admin /
      //    v5-only ids). Cold instances rehydrate it the same way first so
      //    they adopt the SAME account instead of creating a twin.
      const bridgeId = bridgeUserIdFor(owner)
      const existingBridge = findUserByPublicId(bridgeId)
      if (existingBridge) {
        log('reused-bridge')
        return { user: toAuthedUser(bridgeId, existingBridge.id, 'v5-bridge', 'v5 bridge') }
      }
      const rehydratedOk = await maybeRehydrateAccount(bridgeId).catch(() => false)
      const rehydratedBridge = findUserByPublicId(bridgeId)
      if (rehydratedBridge) {
        log('rehydrated-bridge')
        return { user: toAuthedUser(bridgeId, rehydratedBridge.id, 'v5-bridge', 'v5 bridge') }
      }

      // 3. Genuinely first bridge on this instance → create the account.
      //    createUser schedules the account sync, which pins the V8 entry.
      const created = createUser({
        userId: bridgeId,
        name: `V5 bridge (${owner})`,
        email: null,
        password: null,
      })
      log('created', { rehydrateAttempted: rehydratedOk })
      return { user: toAuthedUser(bridgeId, created.user.id, created.apiKey.id, created.apiKey.name) }
    } catch (err) {
      console.error(
        JSON.stringify({
          t: new Date().toISOString(),
          operation: 'v5.bridge.resolve-failed',
          level: 'warn',
          error: err instanceof Error ? err.message.slice(0, 200) : String(err),
        }),
      )
      return null
    }
  })()

  bridgeInFlight.set(owner, task)
  try {
    const entry = await task
    if (entry) bridgeCache.set(owner, entry)
    return entry?.user ?? null
  } finally {
    bridgeInFlight.delete(owner)
  }
}

/**
 * Import the owner's live v5_kv rows into the V8 engine — ONCE per owner per
 * durable lifetime. The marker record (`__v5__`/`bridge_import`) rides the
 * account's own V8 durability, so cold instances that rehydrate the account
 * see it in their engine and skip the import (stale rows can never clobber
 * newer V8 data).
 */
async function ensureOwnerImported(owner: string, user: AuthenticatedUser): Promise<void> {
  if (importedOwners.has(owner)) return
  try {
    // ASYNC read-through: on a cold instance the '__v5__' collection is a
    // lazy ref (shards not yet downloaded) — the SYNC findRecord would miss
    // the marker and re-import stale rows over newer engine data.
    let marker = await findRecordAsync(user.dbUserId, BRIDGE_COLLECTION, BRIDGE_MARKER_KEY).catch(
      () => undefined,
    )
    if (!marker) {
      // Engine may simply be COLD (identity restored from the disk cache,
      // engine registry empty). Converge with the durable tip BEFORE
      // concluding "never imported" — a re-import here would clobber newer
      // engine values with the stale legacy rows (caught by the rig).
      await maybeRehydrateAccount(user.userId, { fresh: true, force: true }).catch(() => false)
      marker = await findRecordAsync(user.dbUserId, BRIDGE_COLLECTION, BRIDGE_MARKER_KEY).catch(
        () => undefined,
      )
    }
    console.log(
      JSON.stringify({
        t: new Date().toISOString(),
        operation: 'v5.bridge.marker',
        level: 'info',
        owner,
        hit: !!marker,
      }),
    )
    if (marker) {
      importedOwners.add(owner)
      return
    }

    // Live rows only (deleted_at IS NULL) — tombstones are meaningless in the
    // engine (absence IS deleted) and re-importing them would resurrect keys.
    const db = await v5db()
    const rs = await db.execute({
      sql: `SELECT collection, key, value, updated_at FROM v5_kv WHERE owner = ? AND deleted_at IS NULL`,
      args: [owner],
    })
    const items: Array<{ collection: string; key: string; value: string; valueType: string }> = []
    for (const raw of rs.rows) {
      const row = raw as Record<string, unknown>
      const collection = String(row.collection || 'default')
      const key = String(row.key)
      if (!key) continue
      const serialized = String(row.value ?? 'null')
      let parsed: unknown = null
      try {
        parsed = JSON.parse(serialized)
      } catch {
        parsed = serialized
      }
      items.push({ collection, key, value: serialized, valueType: detectValueType(parsed) })
    }

    let imported = 0
    if (items.length > 0) imported = upsertRecordsBulk(user.dbUserId, user.userId, items)
    upsertRecordsBulk(user.dbUserId, user.userId, [
      {
        collection: BRIDGE_COLLECTION,
        key: BRIDGE_MARKER_KEY,
        value: JSON.stringify({ at: Date.now(), owner, rows: imported }),
        valueType: 'object',
      },
    ])
    // Durable flush: this also runs the account's FIRST V8 migration (core
    // doc + shard files) when the account is fresh. Best-effort here — every
    // subsequent bridged write re-arms the sync, and the write path itself
    // (setKey/deleteKey) awaits its own durable gate.
    await flushAccountSync(user.userId).catch(() => false)
    importedOwners.add(owner)
    console.log(
      JSON.stringify({
        t: new Date().toISOString(),
        operation: 'v5.bridge.imported',
        level: 'info',
        owner,
        rows: imported,
      }),
    )
  } catch (err) {
    console.error(
      JSON.stringify({
        t: new Date().toISOString(),
        operation: 'v5.bridge.import-failed',
        level: 'warn',
        error: err instanceof Error ? err.message.slice(0, 200) : String(err),
      }),
    )
  }
}

/**
 * One call per v5 data operation: resolve the bridge account AND guarantee
 * the owner's legacy rows were imported. Returns null when the main store is
 * unusable (caller falls back to the legacy path).
 */
export async function bridgeFor(owner: string): Promise<AuthenticatedUser | null> {
  const user = await resolveBridgeUser(owner)
  if (!user) return null
  await ensureOwnerImported(owner, user)
  return user
}

/** Synchronous cache probe — true when the owner's last op took the V8 path. */
export function isOwnerBridged(owner: string): boolean {
  return bridgeCache.has(owner)
}
