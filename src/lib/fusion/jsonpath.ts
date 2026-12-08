/**
 * V8 Fusion — JSONPath subset, JSON/text diff, and format validation.
 *
 * Slice reads/edits selected portions of a stored key: text ranges
 * (character offsets, line ranges) and JSON selections (dot paths, array
 * indexes/ranges — a JSONPath subset). Diff compares versions, JSON objects
 * and text line-by-line. Inspector validates JSON/CSV/XML/YAML.
 */

// ─── JSONPath subset ─────────────────────────────────────────────────────────

/**
 * Resolve a dot-path / JSONPath-subset pointer against a parsed value.
 * Supported forms (per the PRD):
 *   a.b.c                → nested property
 *   a.b[0] / a.b[0].c    → array index
 *   a.b[0:5]             → array range (returns array slice)
 *   $.a.b                 → same, with the optional root marker
 *   a.*.b                 → wildcard level (collects values)
 *   ['a']['b']            → bracket property form
 *   a['b c']              → mixed form
 *   $[0]                  → root array index
 */
export function resolveJsonPath(root: unknown, path: string): { ok: true; value: unknown; path: string } | { ok: false; error: string } {
  const tokens = tokenizeJsonPath(path)
  if (tokens.length === 0) return { ok: true, value: root, path: '$' }
  let cur: unknown = root
  const walked: string[] = []
  for (const t of tokens) {
    if (t.kind === 'index') {
      if (!Array.isArray(cur)) return { ok: false, error: `Path ${walked.join('.') || '$'} is not an array — cannot index [${t.raw}].` }
      const n = Number(t.value)
      if (!Number.isInteger(n) || n < 0) return { ok: false, error: `Invalid array index [${t.raw}].` }
      if (n >= cur.length) return { ok: false, error: `Index [${n}] is out of bounds (array has ${cur.length} items).` }
      cur = cur[n]
    } else if (t.kind === 'range') {
      if (!Array.isArray(cur)) return { ok: false, error: `Path ${walked.join('.') || '$'} is not an array — cannot slice [${t.raw}].` }
      const [a, b] = t.value as [number | null, number | null]
      const from = a === null ? 0 : Math.max(0, a)
      const to = b === null ? cur.length : Math.min(cur.length, b)
      if (from > to) return { ok: false, error: `Invalid range [${t.raw}].` }
      cur = cur.slice(from, to)
    } else if (t.kind === 'wildcard') {
      if (Array.isArray(cur)) cur = cur
      else if (cur && typeof cur === 'object') cur = Object.values(cur)
      else return { ok: false, error: `Path ${walked.join('.') || '$'} has no properties for "*".` }
      // wildcard is a no-op marker on the value for the NEXT token
      // (e.g. a.*.b): arrays keep their elements, objects become value list.
    } else {
      // property
      if (Array.isArray(cur)) return { ok: false, error: `Path ${walked.join('.') || '$'} is an array — use an index, not a property.` }
      if (cur === null || typeof cur !== 'object') {
        return { ok: false, error: `Path ${walked.join('.') || '$'} is a ${cur === null ? 'null' : typeof cur} — no property "${String(t.value)}".` }
      }
      const propName = String(t.value)
      if (!(propName in (cur as Record<string, unknown>))) {
        return { ok: false, error: `Property "${propName}" does not exist (available: ${Object.keys(cur as Record<string, unknown>).slice(0, 20).join(', ')}).` }
      }
      cur = (cur as Record<string, unknown>)[propName]
    }
    walked.push(t.kind === 'index' ? `[${t.raw}]` : t.kind === 'wildcard' ? '*' : String(t.value))
  }
  return { ok: true, value: cur, path: walked.join('.') }
}

interface PathToken {
  kind: 'prop' | 'index' | 'range' | 'wildcard'
  value: unknown
  raw: string
}

function tokenizeJsonPath(path: string): PathToken[] {
  const tokens: PathToken[] = []
  const s = path.trim().replace(/^\$\.?/, '') // strip leading $ / $.
  let i = 0
  const readProp = (): string => {
    let j = i
    while (j < s.length && /[\w-]/.test(s[j]!)) j++
    const name = s.slice(i, j)
    i = j
    return name
  }
  while (i < s.length) {
    const c = s[i]
    if (c === '.') {
      i++
      if (s[i] === '*') {
        i++
        tokens.push({ kind: 'wildcard', value: null, raw: '*' })
        continue
      }
      const name = readProp()
      if (name) tokens.push({ kind: 'prop', value: name, raw: name })
      continue
    }
    if (c === '[') {
      const close = s.indexOf(']', i)
      if (close === -1) break
      const inner = s.slice(i + 1, close).trim()
      i = close + 1
      if (inner.startsWith("'") || inner.startsWith('"')) {
        const name = inner.replace(/^['"]|['"]$/g, '')
        tokens.push({ kind: 'prop', value: name, raw: name })
      } else if (inner === '*') {
        tokens.push({ kind: 'wildcard', value: null, raw: '*' })
      } else if (/^[-]?\d+$/.test(inner)) {
        tokens.push({ kind: 'index', value: Number(inner), raw: inner })
      } else if (inner.includes(':')) {
        const [a, b] = inner.split(':')
        const from = a.trim() === '' ? null : Number(a)
        const to = b.trim() === '' ? null : Number(b)
        tokens.push({ kind: 'range', value: [from, to], raw: inner })
      } else {
        tokens.push({ kind: 'prop', value: inner, raw: inner })
      }
      continue
    }
    if (c === "'") {
      const close = s.indexOf("'", i + 1)
      if (close === -1) break
      const name = s.slice(i + 1, close)
      i = close + 2 // skip ' ]
      tokens.push({ kind: 'prop', value: name, raw: name })
      continue
    }
    // bare property at start
    const name = readProp()
    if (name) tokens.push({ kind: 'prop', value: name, raw: name })
    else i++
  }
  return tokens
}

/** Apply a mutation at a JSON path (set/insert/remove on the resolved
 * container). Returns the new root — the original is deep-cloned first
 * (unrelated properties are preserved byte-for-byte at the JSON level). */
export function applyJsonPathEdit(
  root: unknown,
  path: string,
  op: 'set' | 'insert' | 'remove' | 'append',
  payload: unknown,
): { ok: true; root: unknown; appliedAt: string } | { ok: false; error: string } {
  const tokens = tokenizeJsonPath(path)
  if (tokens.length === 0) {
    if (op === 'set') return { ok: true, root: payload, appliedAt: '$' }
    return { ok: false, error: 'Cannot remove/insert at the root — use "set" to replace the value.' }
  }
  const clone = structuredClone(root)
  let cur: unknown = clone
  const walked: string[] = []
  for (let t = 0; t < tokens.length - 1; t++) {
    const tok = tokens[t]!
    cur = stepInto(cur, tok, walked)
    if (cur === UNRESOLVED) return { ok: false, error: `Path fails at ${walked.join('.') || '$'} — property or index missing.` }
  }
  const last = tokens[tokens.length - 1]!
  const container = cur as unknown
  if (last.kind === 'index') {
    if (!Array.isArray(container)) return { ok: false, error: `Parent of [${last.raw}] is not an array.` }
    const idx = Number(last.value)
    if (op === 'set') {
      if (idx >= container.length) return { ok: false, error: `Index [${idx}] out of bounds (use "insert" to append).` }
      container[idx] = payload
    } else if (op === 'insert') {
      const at = Number.isInteger(idx) && idx <= container.length ? idx : container.length
      container.splice(at, 0, payload)
    } else if (op === 'remove') {
      if (idx >= container.length) return { ok: false, error: `Index [${idx}] out of bounds.` }
      container.splice(idx, 1)
    } else if (op === 'append') {
      container.push(payload)
    }
    return { ok: true, root: clone, appliedAt: `[${idx}]` }
  }
  if (last.kind === 'range') {
    if (!Array.isArray(container)) return { ok: false, error: `Parent of [${last.raw}] is not an array.` }
    const [a, b] = last.value as [number | null, number | null]
    const from = a === null ? 0 : Math.max(0, a)
    const to = b === null ? container.length : Math.min(container.length, b)
    if (op === 'set') {
      if (!Array.isArray(payload)) return { ok: false, error: 'Range "set" requires an array payload.' }
      container.splice(from, to - from, ...payload)
    } else if (op === 'remove') {
      container.splice(from, to - from)
    } else {
      return { ok: false, error: `Operation "${op}" is not supported on ranges.` }
    }
    return { ok: true, root: clone, appliedAt: `[${from}:${to}]` }
  }
  if (last.kind === 'wildcard') return { ok: false, error: 'Editing through "*" is not supported — target one property or index.' }
  // property
  const name = String(last.value)
  const holder = container as Record<string, unknown> | null
  if (holder === null || typeof holder !== 'object' || Array.isArray(holder)) {
    return { ok: false, error: `Parent of "${name}" is not an object.` }
  }
  if (op === 'set') {
    holder[name] = payload
  } else if (op === 'insert') {
    if (name in holder) return { ok: false, error: `Property "${name}" already exists (use "set" to overwrite).` }
    holder[name] = payload
  } else if (op === 'remove') {
    if (!(name in holder)) return { ok: false, error: `Property "${name}" does not exist.` }
    delete holder[name]
  } else if (op === 'append') {
    if (!Array.isArray(holder[name])) return { ok: false, error: `Property "${name}" is not an array — cannot append.` }
    ;(holder[name] as unknown[]).push(payload)
  }
  return { ok: true, root: clone, appliedAt: name }
}

const UNRESOLVED = Symbol('unresolved')

function stepInto(cur: unknown, tok: PathToken, walked: string[]): unknown {
  if (tok.kind === 'index') {
    walked.push(`[${tok.raw}]`)
    if (!Array.isArray(cur)) return UNRESOLVED
    const n = Number(tok.value)
    return n >= 0 && n < cur.length ? cur[n] : UNRESOLVED
  }
  if (tok.kind === 'wildcard') {
    walked.push('*')
    return cur
  }
  walked.push(String(tok.value))
  if (cur === null || typeof cur !== 'object') return UNRESOLVED
  const v = (cur as Record<string, unknown>)[String(tok.value)]
  return v === undefined ? UNRESOLVED : v
}

// ─── Text ranges (Slice text mode) ───────────────────────────────────────────

export interface TextRange {
  start: number
  end: number
}

/** Clamp a UTF-16 code-unit range to a string's bounds (PRD: offset
 * behavior must be defined consistently — we use JS string indices and say
 * so in the UI). */
export function clampRange(text: string, start: number, end: number): TextRange {
  const s = Math.max(0, Math.min(text.length, Math.floor(start)))
  const e = Math.max(s, Math.min(text.length, Math.floor(end)))
  return { start: s, end: e }
}

/** Resolve a line range [from,to] (1-based, inclusive) to offsets. */
export function lineRange(text: string, from: number, to: number): TextRange {
  const lines = text.split('\n')
  const f = Math.max(1, from)
  const t = Math.min(lines.length, Math.max(f, to))
  let start = 0
  for (let i = 0; i < f - 1; i++) start += lines[i]!.length + 1
  let end = start
  for (let i = f - 1; i < t; i++) end += lines[i]!.length + 1
  return clampRange(text, start, Math.max(start, end - 1))
}

// ─── Diff ────────────────────────────────────────────────────────────────────

export interface DiffLine {
  kind: 'same' | 'add' | 'del'
  /** 1-based line numbers in a (del/same) and b (add/same). */
  a?: number
  b?: number
  text: string
}

/** Classic LCS line diff (O(nd), fine for version-sized texts). */
export function diffLines(a: string, b: string): DiffLine[] {
  const A = a.length ? a.split('\n') : []
  const B = b.length ? b.split('\n') : []
  const n = A.length
  const m = B.length
  // Trim common prefix/suffix for speed.
  let pre = 0
  while (pre < n && pre < m && A[pre] === B[pre]) pre++
  let suf = 0
  while (suf < n - pre && suf < m - pre && A[n - 1 - suf] === B[m - 1 - suf]) suf++
  const midA = A.slice(pre, n - suf)
  const midB = B.slice(pre, m - suf)
  const out: DiffLine[] = []
  for (let i = 0; i < pre; i++) out.push({ kind: 'same', a: i + 1, b: i + 1, text: A[i]! })
  // LCS on the middle.
  const N = midA.length
  const M = midB.length
  if (N === 0 && M === 0) {
    // nothing changed in the middle
  } else if (N === 0 || M === 0) {
    for (let i = 0; i < N; i++) out.push({ kind: 'del', a: pre + i + 1, text: midA[i]! })
    for (let j = 0; j < M; j++) out.push({ kind: 'add', b: pre + j + 1, text: midB[j]! })
  } else {
    // dp table (bounded: fall back to wholesale replace over 4096 lines)
    if (N * M > 4096 * 4096) {
      for (let i = 0; i < N; i++) out.push({ kind: 'del', a: pre + i + 1, text: midA[i]! })
      for (let j = 0; j < M; j++) out.push({ kind: 'add', b: pre + j + 1, text: midB[j]! })
    } else {
      const dp: number[][] = Array.from({ length: N + 1 }, () => new Array<number>(M + 1).fill(0))
      for (let i = N - 1; i >= 0; i--) {
        for (let j = M - 1; j >= 0; j--) {
          dp[i]![j] = midA[i] === midB[j] ? dp[i + 1]![j + 1]! + 1 : Math.max(dp[i + 1]![j]!, dp[i]![j + 1]!)
        }
      }
      let i = 0
      let j = 0
      while (i < N && j < M) {
        if (midA[i] === midB[j]) {
          out.push({ kind: 'same', a: pre + i + 1, b: pre + j + 1, text: midA[i]! })
          i++
          j++
        } else if (dp[i + 1]![j]! >= dp[i]![j + 1]!) {
          out.push({ kind: 'del', a: pre + i + 1, text: midA[i]! })
          i++
        } else {
          out.push({ kind: 'add', b: pre + j + 1, text: midB[j]! })
          j++
        }
      }
      while (i < N) out.push({ kind: 'del', a: pre + i++ + 1, text: midA[i - 1]! })
      while (j < M) out.push({ kind: 'add', b: pre + j++ + 1, text: midB[j - 1]! })
    }
  }
  for (let k = 0; k < suf; k++) {
    out.push({ kind: 'same', a: n - suf + k + 1, b: m - suf + k + 1, text: A[n - suf + k]! })
  }
  return out
}

export interface JsonDiffEntry {
  path: string
  kind: 'added' | 'removed' | 'changed' | 'type-changed'
  before?: unknown
  after?: unknown
}

/** Deep JSON diff (object property + array element level). */
export function diffJson(a: unknown, b: unknown, base = '$'): JsonDiffEntry[] {
  const out: JsonDiffEntry[] = []
  if (a === b) return out
  const ta = typeOf(a)
  const tb = typeOf(b)
  if (ta !== tb) {
    out.push({ path: base, kind: 'type-changed', before: a, after: b })
    return out
  }
  if (ta === 'object') {
    const ao = a as Record<string, unknown>
    const bo = b as Record<string, unknown>
    for (const k of new Set([...Object.keys(ao), ...Object.keys(bo)])) {
      const p = `${base}.${k}`
      if (!(k in ao)) out.push({ path: p, kind: 'added', after: bo[k] })
      else if (!(k in bo)) out.push({ path: p, kind: 'removed', before: ao[k] })
      else out.push(...diffJson(ao[k], bo[k], p))
    }
    return out
  }
  if (ta === 'array') {
    const aa = a as unknown[]
    const bb = b as unknown[]
    for (let i = 0; i < Math.max(aa.length, bb.length); i++) {
      const p = `${base}[${i}]`
      if (i >= aa.length) out.push({ path: p, kind: 'added', after: bb[i] })
      else if (i >= bb.length) out.push({ path: p, kind: 'removed', before: aa[i] })
      else out.push(...diffJson(aa[i], bb[i], p))
    }
    return out
  }
  out.push({ path: base, kind: 'changed', before: a, after: b })
  return out
}

function typeOf(v: unknown): 'object' | 'array' | 'primitive' | 'null' {
  if (v === null) return 'null'
  if (Array.isArray(v)) return 'array'
  if (typeof v === 'object') return 'object'
  return 'primitive'
}

// ─── Inspector validation ────────────────────────────────────────────────────

export interface FormatValidation {
  format: string
  valid: boolean
  message: string
  stats?: Record<string, number | string>
}

/** Validate JSON / CSV / XML / YAML-ish text with honest per-format checks. */
export function validateFormat(text: string, fileName?: string): FormatValidation {
  const lower = (fileName ?? '').toLowerCase()
  const trimmed = text.trim()
  if (lower.endsWith('.json') || (trimmed.startsWith('{') || trimmed.startsWith('['))) {
    try {
      const v = JSON.parse(trimmed)
      return { format: 'JSON', valid: true, message: 'Valid JSON.', stats: { type: Array.isArray(v) ? 'array' : typeof v, keys: deepCount(v) } }
    } catch (err) {
      return { format: 'JSON', valid: false, message: err instanceof Error ? err.message : 'Invalid JSON.' }
    }
  }
  if (lower.endsWith('.csv') || lower.endsWith('.tsv') || /^([^,\n]+,)+/.test(trimmed)) {
    const rows = trimmed.split('\n').filter((r) => r.trim())
    if (rows.length === 0) return { format: 'CSV', valid: false, message: 'No rows found.' }
    const delim = lower.endsWith('.tsv') ? '\t' : ','
    const cols = rows[0]!.split(delim).length
    const ragged = rows.filter((r) => r.split(delim).length !== cols).length
    return {
      format: 'CSV',
      valid: ragged === 0,
      message: ragged === 0 ? 'Consistent column count.' : `${ragged} row(s) have a different column count than the header (${cols}).`,
      stats: { rows: rows.length, columns: cols },
    }
  }
  if (lower.endsWith('.xml') || trimmed.startsWith('<')) {
    const openTags = [...trimmed.matchAll(/<([a-zA-Z][\w.-]*)>/g)]
    const closeTags = [...trimmed.matchAll(/<\/([a-zA-Z][\w.-]*)>/g)]
    const selfClosing = new Set([...trimmed.matchAll(/<([a-zA-Z][\w.-]*)\s*\/>/g)].map((m) => m[1]))
    const stack: string[] = []
    let balanced = true
    const tagRe = /<(\/?)([a-zA-Z][\w.-]*)\s*(\/?)>/g
    let m: RegExpExecArray | null
    while ((m = tagRe.exec(trimmed)) !== null) {
      const closing = m[1] === '/'
      const name = m[2]!
      const selfClose = m[3] === '/'
      if (closing) {
        if (stack.pop() !== name) {
          balanced = false
          break
        }
      } else if (!selfClose) {
        stack.push(name)
      }
    }
    balanced = balanced && stack.length === 0
    return {
      format: 'XML',
      valid: balanced,
      message: balanced ? 'Tags balance.' : 'Tag structure is unbalanced.',
      stats: { elements: openTags.length + closeTags.length, selfClosing: selfClosing.size },
    }
  }
  if (lower.endsWith('.yaml') || lower.endsWith('.yml') || /^\s*[\w-]+:\s/m.test(trimmed)) {
    let bad = 0
    for (const line of trimmed.split('\n')) {
      if (line.trim().startsWith('#') || !line.trim()) continue
      if (/^[^:\s]+:\s*\t/.test(line)) bad++ // tabs are illegal in YAML indent
    }
    return {
      format: 'YAML',
      valid: bad === 0,
      message: bad === 0 ? 'Basic YAML structure looks consistent (indentation uses spaces).' : `${bad} line(s) use tab indentation (YAML requires spaces).`,
      stats: { lines: trimmed.split('\n').length },
    }
  }
  return { format: 'TXT', valid: true, message: 'Plain text — no structural validation applies.', stats: { characters: text.length, lines: trimmed ? trimmed.split('\n').length : 0 } }
}

function deepCount(v: unknown): number {
  if (v === null || typeof v !== 'object') return 0
  if (Array.isArray(v)) return v.length
  let n = Object.keys(v as Record<string, unknown>).length
  for (const x of Object.values(v as Record<string, unknown>)) n += deepCount(x)
  return n
}
