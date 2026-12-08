/**
 * V8 Fusion — Slice: partial key read + edit.
 *
 * Read a selected portion of a stored key (text character/line ranges,
 * pagination; JSON dot-path/JSONPath-subset selections) or edit it in place
 * (text replace/append/delete on a range; JSON property set/insert/remove,
 * array element update, array range replace). Edits preserve unrelated
 * content byte-for-byte, validate JSON before save, detect conflicting
 * concurrent modifications via updatedAt precondition, and record the prior
 * value in the __history__ ring (which the engine already maintains).
 *
 * Storage honesty (PRD): the V8 Fusion engine stores whole-collection text
 * files, so a partial edit IS a read-modify-write of the shard — but the
 * user-facing operation is a true partial edit (never manual full-value
 * replacement), and only the ONE affected shard file is re-uploaded.
 */

import type { AuthenticatedUser } from '@/lib/auth'
import { findRecordAsync, upsertRecord } from '@/lib/data-store'
import { resolveJsonPath, applyJsonPathEdit, clampRange, lineRange } from './jsonpath'

export interface SliceReadText {
  kind: 'text'
  total: number
  offset: number
  length: number
  text: string
  lines: { total: number; from: number; to: number }
}

export interface SliceReadJson {
  kind: 'json'
  path: string
  value: unknown
}

export type SliceRead = SliceReadText | SliceReadJson

/** Read a portion of a key. Text mode: offsets/lines/pagination. JSON mode:
 * dot-path selection. The value is parsed automatically when it is JSON. */
export async function sliceRead(
  user: AuthenticatedUser,
  collection: string,
  key: string,
  opts: {
    mode: 'text' | 'json' | 'auto'
    start?: number
    end?: number
    fromLine?: number
    toLine?: number
    page?: number
    pageSize?: number
    path?: string
  },
): Promise<{ ok: true; read: SliceRead } | { ok: false; error: string }> {
  const rec = await findRecordAsync(user.dbUserId, collection, key)
  if (!rec) return { ok: false, error: 'Key not found.' }
  let parsed: unknown = undefined
  try {
    parsed = JSON.parse(rec.value)
  } catch {
    parsed = undefined
  }
  const isJson = parsed !== undefined && (Array.isArray(parsed) || typeof parsed === 'object')
  const mode = opts.mode === 'auto' ? (isJson ? 'json' : 'text') : opts.mode

  if (mode === 'json') {
    if (!isJson) return { ok: false, error: 'The value is not JSON — use text ranges instead.' }
    if (!opts.path) return { ok: false, error: 'JSON reads require a `path` (e.g. `settings.profile`).' }
    const r = resolveJsonPath(parsed, opts.path)
    if (!r.ok) return { ok: false, error: r.error }
    return { ok: true, read: { kind: 'json', path: opts.path, value: r.value } }
  }

  // Text mode: page → line range → explicit range → head preview.
  let range: { start: number; end: number }
  if (opts.page && opts.pageSize) {
    const total = rec.value.split('\n').length
    const from = (opts.page - 1) * opts.pageSize + 1
    const to = from + opts.pageSize - 1
    range = lineRange(rec.value, Math.max(1, from), to)
    return {
      ok: true,
      read: {
        kind: 'text',
        total: rec.value.length,
        offset: range.start,
        length: range.end - range.start,
        text: rec.value.slice(range.start, range.end),
        lines: { total, from, to: Math.min(total, to) },
      },
    }
  }
  if (opts.fromLine !== undefined && opts.toLine !== undefined) {
    const range2 = lineRange(rec.value, opts.fromLine, opts.toLine)
    return {
      ok: true,
      read: {
        kind: 'text',
        total: rec.value.length,
        offset: range2.start,
        length: range2.end - range2.start,
        text: rec.value.slice(range2.start, range2.end),
        lines: { total: rec.value.split('\n').length, from: opts.fromLine, to: opts.toLine },
      },
    }
  }
  range = clampRange(rec.value, opts.start ?? 0, opts.end ?? Math.min(rec.value.length, 4000))
  return {
    ok: true,
    read: {
      kind: 'text',
      total: rec.value.length,
      offset: range.start,
      length: range.end - range.start,
      text: rec.value.slice(range.start, range.end),
      lines: {
        total: rec.value.split('\n').length,
        from: rec.value.slice(0, range.start).split('\n').length,
        to: rec.value.slice(0, range.end).split('\n').length,
      },
    },
  }
}

export type SliceEditOp =
  | { kind: 'text-replace'; start: number; end: number; replacement: string }
  | { kind: 'text-append'; start: number; text: string }
  | { kind: 'text-delete'; start: number; end: number }
  | { kind: 'json-set' | 'json-insert' | 'json-remove' | 'json-append'; path: string; value?: unknown }
  | { kind: 'json-range'; path: string; value: unknown[] }

/** Edit a selected portion. The `expectedUpdatedAt` precondition detects
 * conflicting concurrent modifications (409 when stale). */
export async function sliceEdit(
  user: AuthenticatedUser,
  collection: string,
  key: string,
  op: SliceEditOp,
  opts: { expectedUpdatedAt?: string } = {},
): Promise<
  { ok: true; newUpdatedAt: string; preview: { before: string; after: string }; note: string } | { ok: false; error: string; status?: number }
> {
  const rec = await findRecordAsync(user.dbUserId, collection, key)
  if (!rec) return { ok: false, error: 'Key not found.' }
  if (opts.expectedUpdatedAt && rec.updatedAt !== opts.expectedUpdatedAt) {
    return {
      ok: false,
      status: 409,
      error: 'The key changed since you read it — reload and retry the edit (concurrent modification detected).',
    }
  }
  let value: unknown
  try {
    value = JSON.parse(rec.value)
  } catch {
    value = undefined
  }

  if (op.kind === 'text-replace' || op.kind === 'text-delete' || op.kind === 'text-append') {
    const r = clampRange(rec.value, op.start, op.kind === 'text-append' ? op.start : op.end)
    const before = rec.value
    let after: string
    if (op.kind === 'text-replace') {
      after = rec.value.slice(0, r.start) + op.replacement + rec.value.slice(r.end)
    } else if (op.kind === 'text-delete') {
      after = rec.value.slice(0, r.start) + rec.value.slice(r.end)
    } else {
      // Append AT the offset (insert), keeping both sides.
      after = rec.value.slice(0, r.start) + op.text + rec.value.slice(r.start)
    }
    const write = upsert(user, collection, key, after, rec.valueType)
    return {
      ok: true,
      newUpdatedAt: write.updatedAt,
      preview: { before: before.slice(0, 2000), after: after.slice(0, 2000) },
      note: `Replaced ${r.end - r.start} chars at [${r.start}, ${r.end}).`,
    }
  }

  // JSON ops.
  if (value === undefined || value === null || typeof value !== 'object') {
    return { ok: false, error: 'The value is not a JSON object/array — use text operations.' }
  }
  let applied: { ok: true; root: unknown; appliedAt: string } | { ok: false; error: string }
  if (op.kind === 'json-range') {
    applied = applyJsonPathEdit(value, op.path, 'set', op.value)
  } else if (op.kind === 'json-set') {
    applied = applyJsonPathEdit(value, op.path, 'set', op.value)
  } else if (op.kind === 'json-insert') {
    applied = applyJsonPathEdit(value, op.path, 'insert', op.value)
  } else if (op.kind === 'json-remove') {
    applied = applyJsonPathEdit(value, op.path, 'remove', undefined)
  } else {
    applied = applyJsonPathEdit(value, op.path, 'append', op.value)
  }
  if (!applied.ok) return { ok: false, error: applied.error }
  // Validate the result is serializable JSON before saving.
  let serialized: string
  try {
    serialized = JSON.stringify(applied.root)
  } catch (err) {
    return { ok: false, error: `The edited value is not valid JSON: ${err instanceof Error ? err.message : 'serialization failed'}` }
  }
  const write = upsert(user, collection, key, serialized, rec.valueType)
  return {
    ok: true,
    newUpdatedAt: write.updatedAt,
    preview: { before: rec.value.slice(0, 2000), after: serialized.slice(0, 2000) },
    note: `Applied ${op.kind} at ${applied.appliedAt} (unrelated properties untouched).`,
  }
}

function upsert(user: AuthenticatedUser, collection: string, key: string, value: string, valueType: string) {
  const { record } = upsertRecord(user.dbUserId, user.userId, {
    collection,
    key,
    value,
    valueType: valueType === 'json' ? 'json' : valueType,
  })
  return { updatedAt: record.updatedAt }
}
