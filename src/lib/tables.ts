/**
 * Onyx Base — the relational layer over the V8 Fusion engine: table schemas,
 * row projection, filtering, sorting, and schema validation.
 *
 * A "table" IS a V8 Fusion collection (the engine's namespace for keys) plus
 * an optional SCHEMA record stored in the reserved `__tables__` system
 * collection. Every row = one record: row id = record key, row fields = the
 * record's JSON value (objects spread into fields; scalars under `value`).
 *
 * RLS (row ownership): rows live in per-account engines keyed by the
 * authenticated user's db id — the engine itself scopes every read/write to
 * that account. This is the storage-layer equivalent of `USING (auth.uid() =
 * user_id)`: no API route can read or write another account's rows, and the
 * per-key tableAllowList (checked by authorize()) adds key-level policy on
 * top. Cross-account isolation is enforced by the engine, not by route code.
 */

import type { RecordView } from '@/lib/kv'

// ─── Table schema ───────────────────────────────────────────────────────────

export type ColumnType = 'string' | 'number' | 'boolean' | 'json' | 'any'

export interface ColumnDef {
  name: string
  type: ColumnType
  /** Primary-key column: validated as unique + non-null (the row id column
   * `id` is the engine key and is implicitly primary). */
  primary?: boolean
  unique?: boolean
  nullable?: boolean
  /** JSON default value applied on insert when the field is missing. */
  default?: unknown
}

export interface TableSchema {
  name: string
  columns: ColumnDef[]
  createdAt: string
  updatedAt: string
}

/** Reserved system collection holding every table's schema record. */
export const SYSTEM_TABLES_COLLECTION = '__tables__'

export const MAX_COLUMNS = 64
export const MAX_TABLE_NAME = 64
const TABLE_NAME_RE = /^[A-Za-z_][A-Za-z0-9_-]*$/

export function validateTableName(name: unknown): { ok: true; name: string } | { ok: false; error: string } {
  if (typeof name !== 'string' || !name.trim()) return { ok: false, error: 'Table name is required.' }
  const n = name.trim()
  if (n.length > MAX_TABLE_NAME) return { ok: false, error: `Table name must be ≤ ${MAX_TABLE_NAME} characters.` }
  if (!TABLE_NAME_RE.test(n)) {
    return { ok: false, error: 'Table name must start with a letter or underscore and contain only letters, digits, underscores, or hyphens.' }
  }
  if (n === 'default' || n === SYSTEM_TABLES_COLLECTION) return { ok: false, error: `The name "${n}" is reserved.` }
  return { ok: true, name: n }
}

/** Parse + validate a schema payload (POST /api/v1/tables body.schema). */
export function parseSchema(
  tableName: string,
  raw: unknown,
): { ok: true; schema: TableSchema } | { ok: false; error: string } {
  if (raw === undefined || raw === null) {
    // Schema-less table: still a valid table (pure KV rows).
    return { ok: true, schema: { name: tableName, columns: [], createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() } }
  }
  if (typeof raw !== 'object' || Array.isArray(raw) || !Array.isArray((raw as { columns?: unknown }).columns)) {
    return { ok: false, error: 'Schema must be an object with a "columns" array.' }
  }
  const colsRaw = (raw as { columns: unknown[] }).columns
  if (colsRaw.length > MAX_COLUMNS) return { ok: false, error: `A table may have at most ${MAX_COLUMNS} columns.` }
  const seen = new Set<string>()
  const columns: ColumnDef[] = []
  for (const c of colsRaw) {
    if (typeof c !== 'object' || c === null || Array.isArray(c)) return { ok: false, error: 'Each column must be an object.' }
    const col = c as Record<string, unknown>
    const name = typeof col.name === 'string' ? col.name.trim() : ''
    if (!name || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) {
      return { ok: false, error: `Column name "${String(col.name ?? '')}" is invalid (letters, digits, underscores; must start with letter/underscore).` }
    }
    if (name === 'id') return { ok: false, error: 'Column "id" is reserved — it is the row id (the engine key).' }
    if (seen.has(name)) return { ok: false, error: `Duplicate column "${name}".` }
    seen.add(name)
    const type = (typeof col.type === 'string' ? col.type : 'any') as ColumnType
    if (!['string', 'number', 'boolean', 'json', 'any'].includes(type)) {
      return { ok: false, error: `Column "${name}": type must be one of string, number, boolean, json, any.` }
    }
    columns.push({
      name,
      type,
      primary: col.primary === true,
      unique: col.unique === true,
      nullable: col.nullable === false ? false : true,
      default: 'default' in col ? col.default : undefined,
    })
  }
  const primaries = columns.filter((c) => c.primary)
  if (primaries.length > 1) return { ok: false, error: 'Only one primary column is allowed (the row id already serves as the primary key).' }
  return { ok: true, schema: { name: tableName, columns, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() } }
}

/** Serialize a schema into the stored record value (system `__tables__` row). */
export function schemaToRecordValue(schema: TableSchema): string {
  return JSON.stringify(schema)
}

export function parseSchemaFromRecordValue(value: unknown): TableSchema | null {
  let parsed: unknown = value
  if (typeof value === 'string') {
    try {
      parsed = JSON.parse(value)
    } catch {
      return null
    }
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return null
  const s = parsed as Record<string, unknown>
  if (typeof s.name !== 'string' || !Array.isArray(s.columns)) return null
  return s as unknown as TableSchema
}

// ─── Row shaping ────────────────────────────────────────────────────────────

export interface TableRow {
  id: string
  [field: string]: unknown
}

/** A record → REST row. Object values spread as fields; scalars under `value`. */
export function recordToRow(r: RecordView): TableRow {
  const row: TableRow = { id: r.key }
  if (r.value !== null && typeof r.value === 'object' && !Array.isArray(r.value)) {
    for (const [k, v] of Object.entries(r.value as Record<string, unknown>)) row[k] = v
  } else {
    row.value = r.value
  }
  row.createdAt = r.createdAt
  row.updatedAt = r.updatedAt
  return row
}

// ─── Filtering / sorting / projection ───────────────────────────────────────

export type FilterOp = 'eq' | 'neq' | 'gt' | 'gte' | 'lt' | 'lte' | 'like' | 'in' | 'exists'

export interface RowFilter {
  field: string
  op: FilterOp
  value: string
}

const OPS: FilterOp[] = ['eq', 'neq', 'gt', 'gte', 'lt', 'lte', 'like', 'in', 'exists']

/**
 * Parse `filter` query params. Accepted forms (repeatable, comma-AND):
 *   filter=age:gte:18
 *   filter=name:like:alex
 *   filter=status:in:active|pending
 *   filter=email:exists:true
 */
export function parseFilters(searchParams: URLSearchParams): { ok: true; filters: RowFilter[] } | { ok: false; error: string } {
  const raw = searchParams.getAll('filter')
  const filters: RowFilter[] = []
  for (const f of raw) {
    for (const part of f.split(',').map((s) => s.trim()).filter(Boolean)) {
      const m = /^([A-Za-z_][A-Za-z0-9_]*):([a-z]+):([\s\S]*)$/.exec(part)
      if (!m) return { ok: false, error: `Bad filter "${part}" — expected field:op:value (ops: ${OPS.join(', ')}).` }
      const [, field, opStr, value] = m
      const op = opStr as FilterOp
      if (!OPS.includes(op)) return { ok: false, error: `Unknown filter op "${opStr}" (ops: ${OPS.join(', ')}).` }
      filters.push({ field, op, value })
    }
  }
  return { ok: true, filters }
}

function coerceCell(raw: string): string | number | boolean | null {
  const t = raw.trim()
  if (t === 'true') return true
  if (t === 'false') return false
  if (t === 'null') return null
  if (/^-?\d+(\.\d+)?$/.test(t)) return Number(t)
  return raw
}

function cellMatches(cell: unknown, op: FilterOp, rawValue: string): boolean {
  switch (op) {
    case 'exists':
      return rawValue === 'true' ? cell !== undefined && cell !== null : cell === undefined || cell === null
    case 'in': {
      const set = rawValue.split('|').map((s) => s.trim())
      return set.some((s) => {
        const c = coerceCell(s)
        // Loose equality so `1` matches a stored 1.0 etc.
        return cell === c || (typeof cell === 'number' && typeof c === 'number' && Number.isNaN(cell) === Number.isNaN(c))
      })
    }
    case 'like':
      return String(cell ?? '').toLowerCase().includes(rawValue.toLowerCase())
    case 'eq': {
      if (cell === undefined) return false
      const c = coerceCell(rawValue)
      if (typeof cell === 'number' && typeof c === 'number') return cell === c
      if (typeof cell === 'boolean' && typeof c === 'boolean') return cell === c
      return String(cell) === String(rawValue)
    }
    case 'neq': {
      if (cell === undefined) return false
      return !cellMatches(cell, 'eq', rawValue)
    }
    case 'gt': case 'gte': case 'lt': case 'lte': {
      const c = coerceCell(rawValue)
      // Numeric compare when both sides are numeric.
      if (typeof cell === 'number' && typeof c === 'number') {
        switch (op) {
          case 'gt': return cell > c
          case 'gte': return cell >= c
          case 'lt': return cell < c
          case 'lte': return cell <= c
        }
      }
      const a = String(cell ?? '')
      const b = String(rawValue)
      switch (op) {
        case 'gt': return a > b
        case 'gte': return a >= b
        case 'lt': return a < b
        case 'lte': return a <= b
      }
      return false
    }
  }
}

export function applyFilters(rows: TableRow[], filters: RowFilter[]): TableRow[] {
  if (filters.length === 0) return rows
  return rows.filter((row) => filters.every((f) => cellMatches(row[f.field], f.op, f.value)))
}

export interface SortSpec { field: string; dir: 'asc' | 'desc' }

export function parseSort(searchParams: URLSearchParams): SortSpec | null {
  const raw = searchParams.get('sort')
  if (!raw) return null
  const [field, dirRaw] = raw.split(':').map((s) => s.trim())
  const dir = (dirRaw ?? 'asc').toLowerCase() === 'desc' ? 'desc' : 'asc'
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(field)) return null
  return { field, dir }
}

export function sortRows(rows: TableRow[], sort: SortSpec | null): TableRow[] {
  if (!sort) return rows
  const out = [...rows]
  out.sort((a, b) => {
    const av = a[sort.field]
    const bv = b[sort.field]
    let cmp: number
    if (av === undefined && bv === undefined) cmp = 0
    else if (av === undefined) cmp = 1 // undefined last regardless of dir
    else if (bv === undefined) cmp = -1
    else if (typeof av === 'number' && typeof bv === 'number') cmp = av - bv
    else if (!Number.isNaN(Date.parse(String(av))) && !Number.isNaN(Date.parse(String(bv))) && /date|at$/i.test(sort.field)) cmp = Date.parse(String(av)) - Date.parse(String(bv))
    else cmp = String(av) < String(bv) ? -1 : String(av) > String(bv) ? 1 : 0
    return sort.dir === 'desc' ? -cmp : cmp
  })
  return out
}

export function projectRows(rows: TableRow[], select: string[]): TableRow[] {
  if (select.length === 0) return rows
  const keep = new Set(select)
  keep.add('id')
  return rows.map((row) => {
    const out: TableRow = { id: row.id }
    for (const k of Object.keys(row)) {
      if (keep.has(k) || k === 'id') out[k] = row[k]
    }
    // `select` may include the meta columns explicitly.
    for (const k of ['createdAt', 'updatedAt']) {
      if (keep.has(k)) out[k] = row[k]
    }
    return out
  })
}

// ─── Schema validation ──────────────────────────────────────────────────────

function typeOf(v: unknown): string {
  if (v === null) return 'null'
  if (Array.isArray(v)) return 'json'
  if (typeof v === 'object') return 'json'
  return typeof v
}

/**
 * Validate a row write against the table schema. `existingRows` is the table's
 * current rows (for unique checks). Returns error strings; empty = valid.
 */
export function validateRowAgainstSchema(
  schema: TableSchema | null,
  row: Record<string, unknown>,
  existingRows: TableRow[],
  isUpdate: boolean,
): string[] {
  if (!schema || schema.columns.length === 0) return []
  const errors: string[] = []
  for (const col of schema.columns) {
    const has = Object.prototype.hasOwnProperty.call(row, col.name)
    const v = row[col.name]
    if (!has) {
      if (!isUpdate && !col.nullable && col.default === undefined && !col.primary) {
        errors.push(`Column "${col.name}" is required (not nullable, no default).`)
      }
      continue
    }
    if (v === null || v === undefined) {
      if (!col.nullable) errors.push(`Column "${col.name}" is not nullable.`)
      continue
    }
    const t = typeOf(v)
    if (col.type !== 'any' && col.type !== t && !(col.type === 'json' && (t === 'json'))) {
      errors.push(`Column "${col.name}" expects ${col.type}, got ${t}.`)
    }
  }
  // Unknown-column policy: schemas are CLOSED for writes not in the schema.
  const known = new Set(schema.columns.map((c) => c.name))
  for (const k of Object.keys(row)) {
    if (k === 'id') continue
    if (!known.has(k)) errors.push(`Unknown column "${k}" (schema declares: ${[...known].join(', ') || '—'}).`)
  }
  // Unique checks (scan — honest for the current scale; the engine's
  // deterministic shard index is the fast path for production lookups).
  for (const col of schema.columns.filter((c) => c.unique || c.primary)) {
    if (!Object.prototype.hasOwnProperty.call(row, col.name)) continue
    const v = row[col.name]
    if (v === null || v === undefined) continue
    const clash = existingRows.some((r) => r[col.name] === v && r.id !== row.id)
    if (clash) errors.push(`Column "${col.name}" must be unique — another row already has ${JSON.stringify(v)}.`)
  }
  return errors
}

/** Apply schema column defaults to a row on insert (missing fields only). */
export function applyColumnDefaults(schema: TableSchema | null, row: Record<string, unknown>): void {
  if (!schema) return
  for (const col of schema.columns) {
    if (col.default === undefined) continue
    if (!Object.prototype.hasOwnProperty.call(row, col.name)) row[col.name] = col.default
  }
}
